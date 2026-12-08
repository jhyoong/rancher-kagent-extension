// Types for the vendored portal renderer (markdown.js, kept byte-identical).
// parse() is pure; render() parses the source itself and builds DOM nodes only.
export type Block = unknown;

export function parse(src: string): Block[];
export function render(src: string, doc: Document): DocumentFragment;

declare const Markdown: {
  parse: typeof parse;
  render: typeof render;
};

export default Markdown;
