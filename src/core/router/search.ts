import { getDirective } from '../directive';
import { cleanupGeneration } from '../../template/lifetime';

type Field = HTMLInputElement | HTMLSelectElement;

interface SearchForm {
	form: HTMLFormElement;
	selector: string;
	target: HTMLElement;
	action: URL;
	fields: Field[];
	delay: number;
}

export interface SearchRequest {
	form: HTMLFormElement;
	target: HTMLElement;
	selector: string;
	url: string;
	replace: boolean;
	current(): boolean;
}

function readForm(form: HTMLFormElement): SearchForm | undefined {
	// Form controls are exposed by name and id ahead of native DOM members.
	// Use the prototype with the live form as receiver, including for getters.
	const proto = HTMLFormElement.prototype;
	const delay = proto.getAttribute.call(form, 'g-search')?.trim();
	const selector = proto.getAttribute.call(form, 'g-target')?.trim();
	if (delay == null || !/^\d*$/.test(delay) || Number(delay) > 2147483647 || !selector ||
		!Reflect.get(proto, 'isConnected', form) || getDirective('search') ||
		proto.closest.call(form, '[g-no-boost],[g-ignore],[g-static]') ||
		!(proto.hasAttribute.call(form, 'g-boost') || document.body.hasAttribute('g-boost')) ||
		proto.matches.call(form, '[g-form],[g-submit],[g-current-state],[g-swap],[novalidate]') ||
		(proto.getAttribute.call(form, 'method') || 'get').toLowerCase() !== 'get' ||
		proto.hasAttribute.call(form, 'target') || document.querySelector('base[target]') ||
		Reflect.get(proto, 'enctype', form) === 'text/plain') return;

	let action: URL;
	let target: Element | null;
	try {
		action = new URL(proto.getAttribute.call(form, 'action') || location.pathname, document.baseURI);
		target = document.querySelector(selector);
	} catch { return; }
	if (action.origin !== location.origin || action.username || action.password ||
		action.pathname !== location.pathname || action.search || action.hash ||
		!(target instanceof HTMLElement) || target.contains(form) || proto.contains.call(form, target) ||
		target.matches('[g-outlet]') || proto.querySelector.call(form, 'input[type=image]')) return;

	const names = new Set<string>();
	const query = new URL(location.href).searchParams;
	const fields: Field[] = [];
	for (const el of Array.from(Reflect.get(proto, 'elements', form))) {
		if (el.matches('[formaction],[formmethod],[formtarget],[formenctype],[formnovalidate],[g-validate],input[type=file]') ||
			el.getAttributeNames().some(attr => attr.startsWith('g-model'))) return;
		const name = el.getAttribute('name');
		if (!name || el.matches(':disabled')) continue;
		if (names.has(name) || query.getAll(name).length > 1 || !proto.contains.call(form, el)) return;
		names.add(name);
		if (el instanceof HTMLInputElement && el.type === 'hidden') continue;
		if ((el instanceof HTMLInputElement && (el.type === 'text' || el.type === 'search')) ||
			(el instanceof HTMLSelectElement && !el.multiple)) fields.push(el);
		else return;
	}
	if (!fields.length) return;
	return { form, selector, target, action, fields, delay: delay ? Number(delay) : 350 };
}

function queryUrl({ form, action }: SearchForm): string | undefined {
	const url = new URL(action);
	for (const [key, value] of new FormData(form)) {
		if (typeof value !== 'string') return;
		url.searchParams.append(key, value);
	}
	return url.href;
}

// One router transaction owns the page. Only a search from the same form
// can supersede its own read. Other visits take priority, including writes.
export function createLiveSearch(router: {
	busy(form: HTMLFormElement): boolean;
	cancel(form: HTMLFormElement): void;
	send(request: SearchRequest): void;
}) {
	const composing = new WeakSet<Field>();
	const tracked = new WeakSet<HTMLFormElement>();
	let previous: { form: HTMLFormElement; target: HTMLElement; url: string } | undefined;
	let pending: HTMLFormElement | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let revision = 0;

	function interrupt() {
		clearTimeout(timer);
		pending = undefined;
		revision++;
	}

	function cancel(form: HTMLFormElement) {
		if (pending === form) interrupt();
		router.cancel(form);
	}

	function schedule(search: SearchForm, immediate: boolean) {
		const { form, target } = search;
		cancel(form);
		if (router.busy(form) || search.fields.some(field => composing.has(field))) return;
		if (!tracked.has(form)) {
			tracked.add(form);
			((form as any).__gyos_effects__ ??= []).push(() => {
				tracked.delete(form);
				if (previous?.form === form) previous = undefined;
				cancel(form);
			});
		}
		interrupt();
		pending = form;
		const token = revision;
		const generation = cleanupGeneration(form);
		const run = () => {
			if (token !== revision) return;
			pending = undefined;
			const live = readForm(form);
			if (live?.target !== target || router.busy(form) || !HTMLFormElement.prototype.checkValidity.call(form)) return;
			const url = queryUrl(live);
			if (!url || url === location.href || token !== revision) return;
			router.send({
				form, target, selector: live.selector, url,
				get replace() {
					return previous?.form === form && previous.target === target && previous.url === location.href;
				},
				current: () => token === revision && cleanupGeneration(form) === generation && target.isConnected &&
					readForm(form)?.target === target
			});
		};
		if (immediate) run();
		else timer = setTimeout(run, search.delay);
	}

	function edit(event: Event) {
		const el = event.target;
		if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) return;
		const form = el.form;
		if (!form || !Element.prototype.hasAttribute.call(form, 'g-search')) return;
		const select = el instanceof HTMLSelectElement;
		if ((event.type === 'change') !== select) return;
		if (event.type === 'compositionend') composing.delete(el);
		if (event.type === 'compositionstart' || (event as InputEvent).isComposing) {
			if (event.type === 'compositionstart') composing.add(el);
			cancel(form);
			return;
		}
		const search = readForm(form);
		if (!search || event.defaultPrevented) { cancel(form); return; }
		if (search.fields.includes(el)) schedule(search, select);
	}

	function submit(event: Event, form: HTMLFormElement): boolean {
		if (!Element.prototype.hasAttribute.call(form, 'g-search')) return false;
		const search = readForm(form);
		if (!search || event.defaultPrevented) {
			cancel(form);
			return false;
		}
		event.preventDefault();
		schedule(search, true);
		return true;
	}

	function restore(target?: HTMLElement | null) {
		previous = undefined;
		const query = new URL(location.href).searchParams;
		for (const form of document.querySelectorAll<HTMLFormElement>('form[g-search]')) {
			const search = readForm(form);
			if (!search || (target && target !== search.target)) continue;
			for (const field of search.fields) {
				const saved = query.get(field.name);
				if (saved !== null) field.value = saved;
				else if (target && field instanceof HTMLInputElement) field.value = field.defaultValue;
				else if (target && field instanceof HTMLSelectElement) {
					const options = Array.from(field.options);
					field.selectedIndex = Math.max(0, options.findIndex(option => option.defaultSelected));
				}
			}
		}
	}

	function reset(event: Event) {
		if (event.target instanceof HTMLFormElement && Element.prototype.hasAttribute.call(event.target, 'g-search')) cancel(event.target);
	}

	const events = ['input', 'change', 'compositionstart', 'compositionend'];
	for (const name of events) document.addEventListener(name, edit);
	document.addEventListener('reset', reset);
	restore();
	return {
		interrupt, submit, restore,
		committed(request?: SearchRequest) {
			previous = request && { form: request.form, target: request.target, url: location.href };
		},
		dispose() {
			interrupt();
			for (const name of events) document.removeEventListener(name, edit);
			document.removeEventListener('reset', reset);
		}
	};
}
