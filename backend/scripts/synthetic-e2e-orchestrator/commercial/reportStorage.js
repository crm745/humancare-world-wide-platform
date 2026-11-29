// ONE read-only question about the run's report: is the object in the dedicated test bucket? The patient works in their own browser, so this is what shows
// the request went through the harness's isolated app (any other API stores it elsewhere). Started like a one-time stage: under the egress guard, with an
// environment that can reach only that bucket (env.js, role "storage"). HeadObject only: nothing is downloaded or written.
const { keyFromStoredReference, assertSafeKey, isLegacyLocalKey } = require('../../../src/storage/keys');

const ENTRY = 'scripts/synthetic-e2e-orchestrator/commercial/reportStorage.js';

// The command for a stored document reference (documents.file_url).
function command(reference) {
  const key = assertSafeKey(keyFromStoredReference(reference));
  if (isLegacyLocalKey(key)) throw Object.assign(new Error('the report is on a local disk, not in the test bucket'), { code: 'report_stored_locally' });
  return { entry: ENTRY, args: ['--key', key] };
}

// -> exit code 0 present, 1 anything else. `sdk` is injected for the tests.
async function run({ argv, env, sdk, log = console }) {
  const say = (outcome) => log.log(`[report-storage] ${outcome}`);
  if (argv.length !== 2 || argv[0] !== '--key') { say('refused: arguments'); return 1; }
  if (!env.HC_E2E_TEST_BUCKET || env.AWS_S3_BUCKET !== env.HC_E2E_TEST_BUCKET) { say('refused: the bucket is not the test bucket'); return 1; }
  try {
    const key = assertSafeKey(argv[1]);
    const client = new sdk.S3Client({ region: env.AWS_REGION, credentials: { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY } });
    await client.send(new sdk.HeadObjectCommand({ Bucket: env.HC_E2E_TEST_BUCKET, Key: key }));
    say('the report is in the test bucket');
    return 0;
  } catch (err) {
    say(`not confirmed: ${(err && (err.name || err.code)) || 'error'}`);
    return 1;
  }
}

if (require.main === module) {
  run({ argv: process.argv.slice(2), env: process.env, sdk: require('@aws-sdk/client-s3') }).then((code) => { process.exitCode = code; });
}

module.exports = { ENTRY, command, run };
