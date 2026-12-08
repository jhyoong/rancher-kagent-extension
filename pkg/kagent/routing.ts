import Chat from './pages/Chat.vue';
import { PRODUCT_NAME, CHAT_ROUTE } from './config';

const routes = [
  {
    name:      CHAT_ROUTE,
    path:      `/c/:cluster/${ PRODUCT_NAME }`,
    component: Chat,
    meta:      { product: PRODUCT_NAME },
  },
];

export default routes;
