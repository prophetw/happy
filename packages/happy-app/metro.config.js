const { getDefaultConfig } = require("expo/metro-config");
const path = require("path");

const config = getDefaultConfig(__dirname, {
  // Enable CSS support for web
  isCSSEnabled: true,
});

// Dot builds and tests get a new TMPDIR per run. Metro's disk cache would
// otherwise be archived with the task and never be warm on the next export.
// Local 8989 live dev mode (HAPPY_DEV_8989=1) intentionally keeps Metro's
// persistent file-map and transform cache under its dedicated cache dir.
if (process.env.HAPPY_DEV_8989 !== '1' && (process.env.HAPPY_TASK_ID || (process.env.CI && process.env.EXPO_NO_DOTENV === '1'))) {
  config.cacheStores = [];
  config.unstable_fileMapCacheManagerFactory = () => ({
    async read() { return null; },
    async write() {},
    async end() {},
  });
}

// Add support for .wasm files (required by Skia for all platforms)
// Source: https://shopify.github.io/react-native-skia/docs/getting-started/installation/
config.resolver.assetExts.push('wasm');

// Exclude Tauri Rust, native build outputs, and E2E artifact trees from Metro's file watcher.
// Cargo writes/deletes transient files in src-tauri/target/debug/deps during
// `tauri dev`, which crashes Metro's fallback watcher on Windows with ENOENT.
config.resolver.blockList = [
  /[/\\]src-tauri[/\\]target[/\\].*/,
  /[/\\]\.e2e-artifacts[/\\].*/,
  /[/\\]android[/\\]app[/\\]build[/\\].*/,
  /[/\\]ios[/\\]build[/\\].*/,
];

// Force every preact / preact/hooks import (ESM or CJS, from any package) to
// resolve to a SINGLE file. preact's package.json exports field maps "import"
// to preact.mjs and "require" to preact.js, which makes Metro register two
// separate module instances depending on the importer's module type. Two
// instances mean two `options` objects — preact/hooks patches one,
// @pierre/trees renders against the other, currentComponent stays undefined,
// `r.__H` crashes. Pin to the CJS bundles so everyone shares state.
const preactCjsPath = require.resolve('preact');
const preactHooksCjsPath = require.resolve('preact/hooks');
const baseResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === 'preact') {
    return { filePath: preactCjsPath, type: 'sourceFile' };
  }
  if (moduleName === 'preact/hooks') {
    return { filePath: preactHooksCjsPath, type: 'sourceFile' };
  }
  if (baseResolveRequest) {
    return baseResolveRequest(context, moduleName, platform);
  }
  return context.resolveRequest(context, moduleName, platform);
};

// Enable inlineRequires for proper Skia and Reanimated loading
// Source: https://shopify.github.io/react-native-skia/docs/getting-started/web/
// Without this, Skia throws "react-native-reanimated is not installed" error
// This is cross-platform compatible (iOS, Android, web)
config.transformer.getTransformOptions = async (_, { platform }) => {
  // Both expo export and the development server may use --ignore-scripts installs.
  if (platform === 'web') require('./scripts/flashListWeb.cjs').prepare();
  return {
    transform: {
      experimentalImportSupport: false,
      inlineRequires: true, // Critical for @shopify/react-native-skia
    },
  };
};

const serialize = config.serializer.customSerializer;
config.serializer.customSerializer = async (entry, modules, graph, options) => {
  const output = await serialize(entry, modules, graph, options);
  // Only the app entry contains chat. Skip lazy chunks, workers and native builds.
  if (graph.transformOptions.platform === 'web' && entry === path.join(__dirname, 'index.ts')) {
    require('./scripts/flashListWeb.cjs').verifyBundle(output);
  }
  return output;
};

const enhanceMiddleware = config.server.enhanceMiddleware;
config.server.enhanceMiddleware = (middleware, server) => require('./scripts/workspaceOwnerProxy.cjs')(
  enhanceMiddleware ? enhanceMiddleware(middleware, server) : middleware,
  process.env.HAPPY_WORKSPACE_OWNER_URL,
);

module.exports = config;
