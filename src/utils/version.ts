import manifest from '../../package.json';

// Bundled at build time, independent of the client working directory.
export const PACKAGE_VERSION = manifest.version;
