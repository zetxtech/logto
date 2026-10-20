import { defineConfig, type Options } from 'tsup';

import { defaultConfig } from '../../tsup.shared.config.js';

export const config = Object.freeze({
  ...defaultConfig,
  entry: ['src/index.ts', 'src/workers/tasks/**/*.ts'],
  outDir: 'build',
  onSuccess: 'pnpm run copy:apidocs',
  // CommonJS adm-zip requires Node built-ins at runtime.
  noExternal: [],
  external: ['adm-zip'],
} satisfies Options);

export default defineConfig(config);
