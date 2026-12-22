import { getMountedScope } from '../core/scope-registry';
import { hasUnsafePropertyPath } from '../utils/helpers';

type Refs = Record<string, HTMLElement>;
const liveRefs = new WeakMap<Refs, Map<string, Set<HTMLElement>>>();

/** Keep the factory's refs object stable as structural branches come and go. */
export function registerTemplateRef(el: HTMLElement): void {
	const name = el.getAttribute('g-ref');
	if (!name || hasUnsafePropertyPath(name) || getMountedScope(el)) return;
	// Loop and await aliases are expression scopes, not component instances.
	let owner = el.parentElement;
	while (owner && !getMountedScope(owner)) owner = owner.parentElement;
	if (!owner) return;
	const refs: Refs = getMountedScope(owner).$refs;
	let names = liveRefs.get(refs);
	if (!names) liveRefs.set(refs, names = new Map());
	let nodes = names.get(name);
	if (!nodes) names.set(name, nodes = new Set());
	if (nodes.has(el)) return;
	nodes.add(el);
	refs[name] = el;

	((el as any).__gyos_effects__ ??= []).push(() => {
		nodes.delete(el);
		if (!nodes.size) names.delete(name);
		if (refs[name] !== el) return;
		delete refs[name];
		for (const remaining of nodes) refs[name] = remaining;
	});
}
