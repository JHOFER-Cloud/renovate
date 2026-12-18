import { FlakeHubDatasource } from '../../datasource/flakehub/index.ts';
import { GitRefsDatasource } from '../../datasource/git-refs/index.ts';
import type { LockFileMaintenanceSupport } from '../types.ts';

export { updateArtifacts } from './artifacts.ts';
export { extractPackageFile } from './extract.ts';
export { updateDependency } from './update.ts';

export const supportedDatasources = [
  GitRefsDatasource.id,
  FlakeHubDatasource.id,
];

export const lockFileMaintenanceSupport: LockFileMaintenanceSupport = {
  fileNames: ['flake.lock'],
  delegatedToPackageManager: true,
};

export const url = 'https://nix.dev';

export const defaultConfig = {
  managerFilePatterns: ['/(^|/)flake\\.nix$/'],
  enabled: false,
};
