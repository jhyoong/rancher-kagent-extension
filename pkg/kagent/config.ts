export const PRODUCT_NAME = 'kagent';
export const CHAT_PAGE = 'chat';
// Named c-cluster-<product> so the product menu links straight to it
// (shell/components/nav/TopLevelMenu.vue).
export const CHAT_ROUTE = `c-cluster-${ PRODUCT_NAME }`;
// Query parameters of the chat page: the agent (ns/name) and, from Task 10,
// the open conversation.
export const QUERY_AGENT = 'agent';
export const QUERY_CONVERSATION = 'c';
