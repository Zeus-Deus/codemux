import { realpathSync } from 'node:fs';
import { mergeConfig } from 'vite';
import base from '../../../vite.config';

export default mergeConfig(base, {
  server: { fs: { allow: [process.cwd(), realpathSync('node_modules')] } },
});
