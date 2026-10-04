/**
 * Finding the Garmin store.
 *
 * Garmin is a store, not a brand: it has its own document in the `users.users`
 * collection, identified by the name "garmin". Everything this service does is
 * scoped to that one document, so resolving it is the first thing a run does
 * and the resolution is reported rather than assumed — if it ever matches the
 * wrong account, that has to be visible before a sync writes anything.
 */

import clientPromise from './mongodb.js';

/** Which store this service is for. Overridable without a code change. */
export const STORE_IDENTIFIER = (process.env.GARMIN_STORE || 'garmin').trim();

/** Fields a store can be named by, most specific first. */
const IDENTITY_FIELDS = ['dbName', 'credentials.dbName', 'name', 'companyName', 'email'];

const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const readPath = (doc, path) => path.split('.').reduce((acc, key) => (acc == null ? acc : acc[key]), doc);

/**
 * Which field made the document match, and with what value. Used for the
 * "matched on" line in the dashboard.
 */
export function describeMatch(user, identifier = STORE_IDENTIFIER) {
  const exact = new RegExp(`^${escapeRegExp(identifier)}$`, 'i');
  const loose = new RegExp(escapeRegExp(identifier), 'i');

  for (const test of [exact, loose]) {
    for (const field of IDENTITY_FIELDS) {
      const value = readPath(user, field);
      if (typeof value === 'string' && test.test(value)) {
        return { field, value, exact: test === exact };
      }
    }
  }
  return { field: null, value: null, exact: false };
}

/**
 * How fit a matching document is to be the store a sync runs against.
 *
 * Several accounts can answer to the same name: the store itself, plus the
 * dashboard logins of people who work on it, which carry the same dbName but
 * no storefront connection. Taking whichever comes first syncs the catalog
 * with a login account's credentials and categories, so the document that is
 * actually connected to a storefront has to win, and an active one over an
 * inactive one.
 */
function storeRank(user) {
  const { credentials } = resolveStoreConfig(user);
  const connected = Boolean(credentials.wooUrl || credentials.shopifyDomain);
  return (connected ? 2 : 0) + (user.active === true ? 1 : 0);
}

/**
 * Resolve the Garmin store document.
 *
 * An exact match on any identity field wins. Only when nothing matches exactly
 * does it fall back to a partial match, and the result says which happened, so
 * a loose match is never mistaken for a confident one.
 *
 * When several documents match, the one connected to a storefront is used (see
 * storeRank). `tied` lists the documents that are equally fit, if more than
 * one is: that is a choice this service can't make, and a run refuses it.
 *
 * @returns {Promise<{user: object, match: object, ambiguous: object[], tied: object[]}|null>}
 */
export async function resolveGarminStore(identifier = STORE_IDENTIFIER) {
  if (!identifier) throw new Error('GARMIN_STORE is empty — set it to the store name in users.users');

  const client = await clientPromise;
  const users = client.db('users').collection('users');

  const exact = new RegExp(`^${escapeRegExp(identifier)}$`, 'i');
  const loose = new RegExp(escapeRegExp(identifier), 'i');

  const summarize = user => ({ email: user.email || null, dbName: user.dbName || user.credentials?.dbName || null });

  for (const pattern of [exact, loose]) {
    const matches = await users.find({ $or: IDENTITY_FIELDS.map(field => ({ [field]: pattern })) }).toArray();
    if (!matches.length) continue;

    const bestRank = Math.max(...matches.map(storeRank));
    const best = matches.filter(user => storeRank(user) === bestRank);

    return {
      user: best[0],
      match: describeMatch(best[0], identifier),
      // More than one account answering to the same name is worth surfacing
      // rather than silently taking the first.
      ambiguous: matches.length > 1 ? matches.map(summarize) : [],
      tied: best.length > 1 ? best.map(summarize) : []
    };
  }

  return null;
}

/** The refusal a run gives when it can't tell which document is the store. */
export function describeTie(resolved, identifier = STORE_IDENTIFIER) {
  if (!resolved?.tied?.length) return null;
  const names = resolved.tied.map(entry => entry.email || entry.dbName || 'unnamed').join(', ');
  return `${resolved.tied.length} accounts named "${identifier}" could be the store (${names}) — refusing to pick one`;
}

/**
 * Pull credentials and classification config out of the store document.
 * Reads the same shapes the main processing service reads.
 */
export function resolveStoreConfig(user) {
  const credentials = user.credentials || user.onboarding?.credentials || {};
  const configuration = user.configuration || {};

  return {
    email: user.email,
    credentials,
    platform: user.platform || credentials.platform || configuration.platform,
    dbName: credentials.dbName || configuration.dbName || user.onboarding?.dbName || user.dbName,
    categories: configuration.categories?.list || credentials.categories || [],
    userTypes: configuration.types?.list || credentials.type || [],
    softCategories: configuration.softCategories?.list || credentials.softCategories || [],
    colors: configuration.colors?.list || credentials.colors || []
  };
}

/**
 * Describe the storefront connection a run will use, for the dashboard.
 *
 * Reports the shop URL and *whether* API credentials are present, never their
 * values — this is read by a browser, so a key or secret must never appear in
 * it. Which mode is reported matters: without WooCommerce keys the pipeline
 * silently falls back to the public `/wp-json` endpoint, which returns a
 * thinner catalog, and that is worth seeing before wondering why a run came
 * back short.
 */
export function describeConnection({ platform, credentials = {} } = {}) {
  if (platform === 'woocommerce') {
    const hasApiCredentials = Boolean(credentials.wooKey && credentials.wooSecret);
    return {
      platform,
      url: credentials.wooUrl || null,
      hasApiCredentials,
      mode: hasApiCredentials ? 'woo-rest-api' : 'woo-public-fallback'
    };
  }

  if (platform === 'shopify') {
    const hasClientCredentials = Boolean(credentials.shopifyClientId && credentials.shopifyClientSecret);
    const hasToken = Boolean(credentials.shopifyToken);
    return {
      platform,
      url: credentials.shopifyDomain || null,
      hasApiCredentials: hasClientCredentials || hasToken,
      mode: hasClientCredentials ? 'shopify-client-credentials' : hasToken ? 'shopify-access-token' : 'shopify-public-fallback'
    };
  }

  return { platform: platform || null, url: null, hasApiCredentials: false, mode: 'unknown' };
}
