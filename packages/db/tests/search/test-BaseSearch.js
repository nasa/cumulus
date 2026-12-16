const test = require('ava');
const cryptoRandomString = require('crypto-random-string');
const range = require('lodash/range');

const {
  destroyLocalTestDb,
  CollectionPgModel,
  fakeCollectionRecordFactory,
  fakeGranuleRecordFactory,
  generateLocalTestDb,
  GranulePgModel,
  GranuleSearch,
  migrationDir,
} = require('../../dist');

const testDbName = `base_search_${cryptoRandomString({ length: 10 })}`;

test.before(async (t) => {
  const { knexAdmin, knex } = await generateLocalTestDb(testDbName, migrationDir);
  t.context.knexAdmin = knexAdmin;
  t.context.knex = knex;

  t.context.collectionPgModel = new CollectionPgModel();
  t.context.granulePgModel = new GranulePgModel();

  t.context.collection = fakeCollectionRecordFactory();
  const [pgCollection] = await t.context.collectionPgModel.create(
    t.context.knex,
    t.context.collection
  );
  t.context.collectionCumulusId = pgCollection.cumulus_id;
});

test.after.always(async (t) => {
  await destroyLocalTestDb({
    knex: t.context.knex,
    knexAdmin: t.context.knexAdmin,
    testDbName,
  });
});

test('getSearchQuery() returns a query builder that, when run directly, matches query()\'s own results', async (t) => {
  const { knex, granulePgModel, collectionCumulusId } = t.context;

  const granules = range(5).map(() => fakeGranuleRecordFactory({
    collection_cumulus_id: collectionCumulusId,
    status: 'completed',
  }));
  await granulePgModel.insert(knex, granules);

  const search = new GranuleSearch({
    queryStringParameters: { status: 'completed', limit: 'null' },
  });

  const rowsFromGetSearchQuery = await search.getSearchQuery(knex);
  const { results: rowsFromQuery } = await search.query(knex);

  t.true(rowsFromGetSearchQuery.length >= 5);
  t.is(rowsFromGetSearchQuery.length, rowsFromQuery.length);
  const idsFromGetSearchQuery = rowsFromGetSearchQuery.map((r) => r.granule_id).sort();
  const idsFromQuery = rowsFromQuery.map((r) => r.granuleId).sort();
  t.deepEqual(idsFromGetSearchQuery, idsFromQuery);
});

test('getSearchQuery() applies the same filters as the full search vocabulary (term/range/sort)', async (t) => {
  const { knex, granulePgModel, collectionCumulusId } = t.context;

  const matching = fakeGranuleRecordFactory({
    collection_cumulus_id: collectionCumulusId,
    status: 'running',
    duration: 42,
  });
  const nonMatching = fakeGranuleRecordFactory({
    collection_cumulus_id: collectionCumulusId,
    status: 'failed',
    duration: 99,
  });
  await granulePgModel.insert(knex, [matching, nonMatching]);

  const search = new GranuleSearch({
    queryStringParameters: { status: 'running', limit: 'null' },
  });
  const rows = await search.getSearchQuery(knex);

  t.true(rows.every((r) => r.status === 'running'));
  t.true(rows.some((r) => r.granule_id === matching.granule_id));
  t.false(rows.some((r) => r.granule_id === nonMatching.granule_id));
});
