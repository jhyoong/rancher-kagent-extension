import { importTypes } from '@rancher/auto-import';
import { IPlugin } from '@shell/core/types';
import routes from './routing';

// Init the package
export default function(plugin: IPlugin): void {
  // Auto-import model, detail, edit and l10n from the folders
  importTypes(plugin);

  // Provide plugin metadata from package.json
  plugin.metadata = require('./package.json');

  // Cluster-level "kagent" product with a chat page
  // Shell calls the module's init() (extension-manager-impl.js), not the module itself
  plugin.addProduct(require('./product')); // eslint-disable-line @typescript-eslint/no-var-requires
  plugin.addRoutes(routes);
}
