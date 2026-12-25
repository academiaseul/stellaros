/**
 * Every piece of text the console puts on screen goes through the Explainer's visible(): memos,
 * operation summaries, names and server messages can hold characters that hide or reorder text.
 * Preact calls this hook for every element, so a new screen cannot forget it. Values the person types
 * (inputs) are left as they are. main.tsx imports this module before anything is drawn.
 */
import { options, type VNode } from 'preact';
import { visible } from '@stellaros/explainer/text';

/** Attributes that are shown or read aloud as text. */
const TEXT_ATTRIBUTES = ['title', 'aria-label', 'placeholder', 'alt'];

const clean = (child: unknown): unknown => (typeof child === 'string' ? visible(child) : Array.isArray(child) ? child.map(clean) : child);

const previous = options.vnode;
options.vnode = (vnode: VNode) => {
  if (typeof vnode.type === 'string') {
    const props = vnode.props as Record<string, unknown>;
    if (props.children !== undefined) props.children = clean(props.children);
    for (const name of TEXT_ATTRIBUTES) if (typeof props[name] === 'string') props[name] = visible(props[name]);
  }
  previous?.(vnode);
};
