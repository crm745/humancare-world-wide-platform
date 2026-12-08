/* global jest */
// The shared in-memory database for the HTTP-level quotation tests (the application holds a reference to it, so it is reset IN PLACE).
const kit = require('./quotation-test-kit');

const world = kit.makeWorld();
const db = kit.attachInvoices(kit.makePrisma(world), world); // the HTTP world includes the invoice table: an acceptance now creates the invoice
db.adminUser.findUnique = jest.fn(async ({ where }) => { const a = world.admins.find((x) => x.id === where.id); return a ? { ...a } : null; });
db.adminPasskey = { count: jest.fn(async () => 0) };

const reset = () => { for (const key of Object.keys(world)) delete world[key]; Object.assign(world, kit.makeWorld()); };

// A person's publication verifies the Case's Deal and its file first: stand in for those reads with the request's own Deal holding the confirmed version.
function stubLinkedDeal() {
  process.env.BITRIX_DEAL_PROFILE = 'test';
  const api = require('../../src/modules/bitrix/bitrix-deal.api');
  const version = () => [...world.quotations].reverse().find((q) => q.status === 'confirmed') || {};
  jest.spyOn(api, 'getDealFileField').mockImplementation(async () => ({ status: 'ok', file: { id: version().bitrixFileId } }));
  jest.spyOn(api, 'downloadBitrixFile').mockImplementation(async () => ({ sha256: version().sha256 }));
  return jest.spyOn(api, 'getDeal').mockImplementation(async () => ({
    status: 'ok',
    deal: { ...kit.identityFields(world.request), ...kit.dealBody(), [kit.FILE_FIELD]: { id: version().bitrixFileId }, [kit.AMOUNT_FIELD]: version().bitrixAmountRaw, [kit.CURRENCY_FIELD]: version().bitrixCurrencyRaw },
  }));
}

module.exports = { world, db, reset, kit, stubLinkedDeal };
