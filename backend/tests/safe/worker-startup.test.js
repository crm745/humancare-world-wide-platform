/* global describe, test, expect, jest */
// Tests for worker startup database connection, safe diagnostics, and graceful shutdown (src/worker.js).
const { createJobRunner } = require('../../src/jobs/job-runner');
const {
  DEFAULT_INIT_FAILURE_THRESHOLD,
  MIN_INIT_FAILURE_THRESHOLD,
  MAX_INIT_FAILURE_THRESHOLD,
  resolveInitFailureThreshold,
  createShutdown,
  startWorker,
} = require('../../src/worker');

const SECRET_MSG = 'Can\'t reach database server at mysql://admin:s3cr3tPass@prod-rds.internal:3306/humancare_production patient=JohnDoe';
const makeLogger = () => ({ log: jest.fn(), error: jest.fn(), warn: jest.fn() });

describe('resolveInitFailureThreshold', () => {
  test('returns bounded threshold for unset, invalid, out-of-range, and valid values', () => {
    expect(resolveInitFailureThreshold({})).toBe(DEFAULT_INIT_FAILURE_THRESHOLD);
    expect(resolveInitFailureThreshold({ WORKER_PRISMA_INIT_FAILURE_THRESHOLD: '' })).toBe(DEFAULT_INIT_FAILURE_THRESHOLD);
    expect(resolveInitFailureThreshold({ WORKER_PRISMA_INIT_FAILURE_THRESHOLD: 'abc' })).toBe(DEFAULT_INIT_FAILURE_THRESHOLD);
    expect(resolveInitFailureThreshold({ WORKER_PRISMA_INIT_FAILURE_THRESHOLD: '1' })).toBe(MIN_INIT_FAILURE_THRESHOLD);
    expect(resolveInitFailureThreshold({ WORKER_PRISMA_INIT_FAILURE_THRESHOLD: '999' })).toBe(MAX_INIT_FAILURE_THRESHOLD);
    expect(resolveInitFailureThreshold({ WORKER_PRISMA_INIT_FAILURE_THRESHOLD: '8' })).toBe(8);
  });
});

describe('startWorker', () => {
  test('connects Prisma before starting scheduled jobs on success', async () => {
    const order = [];
    const prismaClient = {
      $connect: jest.fn(async () => { order.push('connect'); }),
      $disconnect: jest.fn(async () => { order.push('disconnect'); }),
    };
    const runner = {
      start: jest.fn(() => { order.push('runner.start'); }),
      stop: jest.fn(async () => {}),
    };
    const logger = makeLogger();
    const exit = jest.fn();

    const ok = await startWorker({
      prismaClient,
      runner,
      jobsList: [{ name: 'bitrix-retry' }, { name: 'scan-request-documents' }],
      logger,
      exit,
    });

    expect(ok).toBe(true);
    expect(order).toEqual(['connect', 'runner.start']);
    expect(exit).not.toHaveBeenCalled();
    expect(prismaClient.$disconnect).not.toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledWith('[worker] Started jobs: bitrix-retry, scan-request-documents');
  });

  test('does not start scheduled jobs, logs safe diagnostic, disconnects, and exits(1) when $connect fails', async () => {
    const prismaClient = {
      $connect: jest.fn(async () => {
        throw Object.assign(new Error(SECRET_MSG), {
          name: 'PrismaClientInitializationError',
          errorCode: 'P1001',
          clientVersion: '6.19.3',
          cause: Object.assign(new Error(SECRET_MSG), { name: 'Error', code: 'ECONNREFUSED' }),
        });
      }),
      $disconnect: jest.fn(async () => {}),
    };
    const runner = { start: jest.fn(), stop: jest.fn(async () => {}) };
    const logger = makeLogger();
    const exit = jest.fn();

    const ok = await startWorker({
      prismaClient,
      runner,
      jobsList: [{ name: 'bitrix-retry' }],
      logger,
      exit,
    });

    expect(ok).toBe(false);
    expect(runner.start).not.toHaveBeenCalled();
    expect(prismaClient.$disconnect).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    expect(logger.error).toHaveBeenCalledWith('[worker] Initial database connection failed: P1001 (prisma-initialization)');
    expect(logger.warn).toHaveBeenCalledWith(
      '[prisma-diag] category=prisma-initialization class=PrismaClientInitializationError code=P1001 clientVersion=6.19.3 causeClass=Error causeCode=ECONNREFUSED'
    );
    expect(JSON.stringify(logger.error.mock.calls)).not.toMatch(/s3cr3tPass|mysql:|prod-rds|JohnDoe/i);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toMatch(/s3cr3tPass|mysql:|prod-rds|JohnDoe/i);
  });

  test('handles unknown error codes safely and still exits(1) if $disconnect rejects', async () => {
    const prismaClient = {
      $connect: jest.fn(async () => {
        throw Object.assign(new Error(SECRET_MSG), {
          name: 'PrismaClientInitializationError',
          errorCode: 'bad code with spaces',
        });
      }),
      $disconnect: jest.fn(async () => { throw new Error('disconnect failed'); }),
    };
    const runner = { start: jest.fn(), stop: jest.fn(async () => {}) };
    const logger = makeLogger();
    const exit = jest.fn();

    const ok = await startWorker({
      prismaClient,
      runner,
      jobsList: [{ name: 'bitrix-retry' }],
      logger,
      exit,
    });

    expect(ok).toBe(false);
    expect(runner.start).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
    expect(logger.error).toHaveBeenCalledWith(
      '[worker] Initial database connection failed: PrismaClientInitializationError (prisma-initialization)'
    );
  });
});

describe('createShutdown', () => {
  test('stops job runner, disconnects Prisma, and exits with requested code', async () => {
    const order = [];
    const runner = { stop: jest.fn(async () => { order.push('stop'); }) };
    const prismaClient = { $disconnect: jest.fn(async () => { order.push('disconnect'); }) };
    const logger = makeLogger();
    const exit = jest.fn();

    const shutdown = createShutdown({ runner, prismaClient, logger, exit });
    await shutdown('SIGTERM');

    expect(order).toEqual(['stop', 'disconnect']);
    expect(exit).toHaveBeenCalledWith(0);
  });

  test('exits(1) on forced exit code or disconnect error without leaking raw messages', async () => {
    const runner = { stop: jest.fn(async () => {}) };
    const prismaClient = { $disconnect: jest.fn(async () => { throw new Error(SECRET_MSG); }) };
    const logger = makeLogger();
    const exit = jest.fn();

    const shutdown = createShutdown({ runner, prismaClient, logger, exit });
    await shutdown('PRISMA_INIT_FAILURE', 1);

    expect(exit).toHaveBeenCalledWith(1);
    expect(JSON.stringify(logger.error.mock.calls)).not.toMatch(/s3cr3tPass|mysql:|JohnDoe/i);
  });

  test('complete fatal recovery stops scheduled jobs, waits for active jobs, disconnects Prisma, and exits(1) once', async () => {
    jest.useFakeTimers();
    try {
      const logger = makeLogger();
      const events = [];
      let releaseActiveJob;
      const activeJobHold = new Promise((resolve) => {
        releaseActiveJob = () => {
          events.push('active-job-finished');
          resolve();
        };
      });

      const activeRun = jest.fn(() => {
        events.push('active-job-started');
        return activeJobHold;
      });
      const failingRun = jest.fn(async () => {
        events.push('failing-job-tick');
        throw Object.assign(new Error(SECRET_MSG), {
          name: 'PrismaClientInitializationError',
          errorCode: 'P1001',
        });
      });
      const periodicRun = jest.fn(async () => {
        events.push('periodic-job-tick');
      });

      const prismaClient = {
        $connect: jest.fn(async () => {}),
        $disconnect: jest.fn(async () => { events.push('prisma-disconnect'); }),
      };
      const exit = jest.fn((code) => { events.push(`exit:${code}`); });

      let shutdownPromise = null;
      let shutdownCalls = 0;
      const runner = createJobRunner([
        { name: 'active-job', intervalMs: 60000, runOnStart: true, run: activeRun },
        { name: 'failing-job', intervalMs: 1000, runOnStart: false, run: failingRun },
        { name: 'periodic-job', intervalMs: 1000, runOnStart: false, run: periodicRun },
      ], {
        logger,
        initFailureThreshold: 3,
        onFatalInitFailure: () => {
          shutdownCalls += 1;
          shutdownPromise = shutdown('PRISMA_INIT_FAILURE', 1);
        },
      });
      const shutdown = createShutdown({ runner, prismaClient, logger, exit });

      const started = await startWorker({
        prismaClient,
        runner,
        jobsList: [{ name: 'active-job' }, { name: 'failing-job' }, { name: 'periodic-job' }],
        logger,
        exit,
      });
      expect(started).toBe(true);

      await jest.advanceTimersByTimeAsync(3000);

      // Threshold reached once; shutdown is waiting on active-job before disconnecting/exiting.
      expect(shutdownCalls).toBe(1);
      expect(prismaClient.$disconnect).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();

      const failingCallsAtShutdown = failingRun.mock.calls.length;
      const periodicCallsAtShutdown = periodicRun.mock.calls.length;

      // Advance timers further during shutdown: no new scheduled jobs may start.
      await jest.advanceTimersByTimeAsync(5000);
      expect(failingRun).toHaveBeenCalledTimes(failingCallsAtShutdown);
      expect(periodicRun).toHaveBeenCalledTimes(periodicCallsAtShutdown);

      // Finish active job and await shutdown completion.
      releaseActiveJob();
      await shutdownPromise;

      expect(prismaClient.$disconnect).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(1);
      expect(events.indexOf('active-job-finished')).toBeLessThan(events.indexOf('prisma-disconnect'));
      expect(events.indexOf('prisma-disconnect')).toBeLessThan(events.indexOf('exit:1'));
    } finally {
      jest.useRealTimers();
    }
  });
});
