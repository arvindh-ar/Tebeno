/**
 * Metro bundles from `mobile/`, but most of this app lives in `web/src`.
 *
 * The intent matcher, the phrase table, the guidance engine and the whole
 * conversation state machine use no browser APIs at all, so they are shared
 * rather than copied. A copy would drift, and the half that drifted would be
 * the half without the tests.
 *
 * Metro refuses to resolve files outside the project root unless they are
 * listed here, and it needs nodeModulesPaths pointing back at this folder so
 * a shared module importing `react` finds the one Metro is bundling.
 */
const { getDefaultConfig } = require('expo/metro-config');
const path = require('node:path');

const projectRoot = __dirname;
const repoRoot = path.resolve(projectRoot, '..');
const sharedRoot = path.resolve(repoRoot, 'web/src');

const config = getDefaultConfig(projectRoot);

config.watchFolders = [sharedRoot];

config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(repoRoot, 'node_modules'),
];

// `web/` has its own node_modules with react and react-dom in it. If Metro
// walks into those, the app ends up with two copies of React and renders
// nothing, with an error that does not mention the real cause.
config.resolver.blockList = [
  new RegExp(`${path.resolve(repoRoot, 'web/node_modules').replace(/[\\/]/g, '[\\\\/]')}.*`),
];

module.exports = config;
