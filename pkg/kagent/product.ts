import { IPlugin } from '@shell/core/types';
import { PRODUCT_NAME, CHAT_PAGE, CHAT_ROUTE } from './config';

// Cluster-level product: shows up in each cluster's menu (inStore 'cluster').
// Uses only the Products/routes API (Rancher >= 2.7), so it runs on 2.13 and 2.14.
export function init($plugin: IPlugin, store: any) {
  const { product, virtualType, basicType } = $plugin.DSL(store, PRODUCT_NAME);

  product({
    icon:                'ai',
    inStore:             'cluster',
    weight:              50,
    showNamespaceFilter: false,
  });

  virtualType({
    labelKey:   'kagent.nav.chat',
    name:       CHAT_PAGE,
    route:      { name: CHAT_ROUTE, params: { product: PRODUCT_NAME } },
  });

  basicType([CHAT_PAGE]);
}
