/**
 * GyosJs Router v0
 * MPA boost navigation inspired by Turbo Drive.
 * Implements attribute-driven routing, snapshot caching, and persistent islands.
 */
import { mountAll } from '../component';
import { getScopeFromElement } from '../scope-registry';
import { disposeEffects } from '../../template/cleanup';
import { evaluateExpression } from '../../template/expression';
import { captureModelDrafts, mountWithModelDrafts, trackDraftEdits } from '../../template/model';
import { ProgressBar } from '../../utils/progress-bar';
import { showTargetSpinner, hideTargetSpinner } from '../../utils/target-spinner';
import { log } from '../../utils/helpers';
import { cacheInitialPageScripts } from './script';
import { detachPersist, mergePersistIntoLive, trackPersistedFocus } from './persist';
import { performSwap } from './swap';
import { handleScroll, saveScrollPosition } from './scroll';
import { diffNodes, rememberResourceUrls } from './diff-nodes';
import { guardFormMount, shouldDeferToFormValidation } from '../../form/form-submission';
import { prepareNavigationHtml } from './csp-html';
import { createLiveSearch, type SearchRequest } from './search';

export interface RouterOptions {
	showProgress?: boolean; // Show progress bar during navigation (default: true)
}

export interface BoostFormEventDetail {
	form: HTMLFormElement;
	url: string;
	status: number | null;
	outcome: NavigationOutcome | null;
	committed: boolean;
	fallback: boolean;
}
const submittingForms = new WeakSet<HTMLFormElement>();

export type NavigationOutcome = 'success' | 'http-error' | 'network-error' | 'aborted' | 'invalid-response' | 'fallback' | 'error';

export interface NavigationContext {
	from: string;
	url: string;
	method: string;
	trigger: Element | null;
	target: HTMLElement | null;
	form: HTMLFormElement | null;
	popstate: boolean;
	signal: AbortSignal;
	status: number | null;
	committed: boolean;
	fallback: boolean;
	outcome: NavigationOutcome | null;
}

type NavigationHook = (url: string, context: NavigationContext) => void;

interface NavigateOptions {
	url: string;
	method: string;
	trigger?: Element | null;
	form?: HTMLFormElement | null;
	formData?: FormData | null;
	formEncoding?: string;
	jsonData?: Record<string, any> | null;
	replace?: boolean;
	changeState?: boolean;
	popstate?: boolean;
	savedScroll?: { x: number; y: number };
	targetSelector?: string | null;
	targetOutletIndex?: number | null;
	swapMode?: string;
	currentHead?: boolean;
	signal?: AbortSignal;
	scroll?: boolean;
	fresh?: boolean;
	background?: boolean;
	strictTarget?: boolean;
	search?: SearchRequest;
	strictSource?: boolean;
	onEnd?: (context: NavigationContext) => void;
	historyFragment?: HTMLElement;
	staticHistoryFragment?: boolean;
	historyEntryId?: string | null;
	scrollSourceEntryId?: string | null;
}

/** Options for an explicit same-origin GET navigation. */
export interface NavigationOptions {
	history?: 'push' | 'replace' | 'none';
	target?: string;
	swap?: 'inner' | 'replace' | 'morph' | 'append' | 'prepend';
	scroll?: boolean;
	currentHead?: boolean;
	signal?: AbortSignal;
}

export interface RefreshOptions extends NavigationOptions {
	/** Skip when another router transaction is in progress. */
	background?: boolean;
	/** Require the target selector in a complete HTML response. Fragments may omit it. */
	strictSource?: boolean;
}

async function visit(
	url: string | URL,
	options: NavigationOptions,
	refreshPolicy?: Pick<NavigateOptions, 'fresh' | 'background' | 'strictSource'>
): Promise<NavigationContext> {
	const destination = new URL(url, document.baseURI);
	if (!['http:', 'https:'].includes(destination.protocol) || destination.origin !== location.origin || destination.username || destination.password) {
		throw new TypeError('Gyos.navigate requires a same-origin HTTP(S) URL without credentials.');
	}
	if (options.target !== undefined && !(document.querySelector(options.target) instanceof HTMLElement)) {
		throw new TypeError('Gyos.navigate target does not exist.');
	}
	if (!document.querySelector('[g-boost]')) {
		throw new TypeError('Gyos.navigate requires a g-boost layout.');
	}
	startRouter();
	let result!: NavigationContext;
	await navigateRequest({
		url: destination.href, method: 'GET',
		changeState: options.history !== 'none', replace: options.history === 'replace',
		targetSelector: options.target, strictTarget: options.target !== undefined, swapMode: options.swap,
		currentHead: options.currentHead, scroll: options.scroll, signal: options.signal, ...refreshPolicy,
		onEnd: context => { result = context; }
	});
	return result;
}

/** Navigate through the boost pipeline. Resolves after navigation-end hooks. */
export function navigate(url: string | URL, options: NavigationOptions = {}): Promise<NavigationContext> {
	return visit(url, options);
}

/** Fetch the current URL again, preserving history and scroll by default. */
export function refresh({ background, strictSource, ...options }: RefreshOptions = {}): Promise<NavigationContext> {
	if (strictSource === true && options.target === undefined) {
		return Promise.reject(new TypeError('Gyos.refresh with strictSource requires a target selector.'));
	}
	return visit(location.href, { history: 'none', scroll: false, ...options }, {
		fresh: true, background: background === true, strictSource: strictSource === true
	});
}

interface RouterHistoryState {
	targetSelector: string | null;
	targetOutletIndex: number | null;
	swapMode: string;
	currentHead: boolean;
	staticFragment?: boolean;
}

interface GyosHistoryState {
	gyos?: boolean;
	gyosEntryId?: string;
	gyosRoutes?: Record<string, RouterHistoryState>;
	scroll?: { x: number; y: number };
}

interface Snapshot {
	html: string;
	fullDocument: boolean;
	// A selector, an anonymous outlet index, or null for the global outlet.
	target: string | number | null;
}

interface BrowserHistoryEntry {
	key: string;
	index: number;
}

interface BrowserNavigation {
	currentEntry: BrowserHistoryEntry | null;
	canGoForward: boolean;
	entries(): BrowserHistoryEntry[];
}

const snapshots = new Map<string, Snapshot>();
const preloadCache = new Map<string, { request: Promise<Response>; controller: AbortController }>();
let preloadHover: { url: string; x: number; y: number; used: boolean } | undefined;
const scrollPositions = new Map<string, { x: number; y: number }>();
const historyFragments = new Map<string, Map<string, HTMLElement>>();
const maxHistoryFragmentPairs = 32;
const historyFragmentPairs = new Map<string, string>();
const fragmentEntryIds = new Map<string, string>();
let routerStarted = false;
let navigationSequence = 0;
let historyEntrySequence = 0;
let progressBarEnabled = true;
let currentUrl = canonicalUrl(window.location.href, true);
let currentHistoryEntryId = (history.state as GyosHistoryState | null)?.gyosEntryId || null;

interface NavigationTransaction {
	searchForm?: HTMLFormElement;
	id: number;
	controller: AbortController;
	interval: ReturnType<typeof setInterval> | null;
	spinner: HTMLElement | null;
	persistedFocus: ReturnType<typeof trackPersistedFocus>;
	committing: boolean;
	done: Promise<void>;
	resolveDone: () => void;
}

let activeNavigation: NavigationTransaction | null = null;
let waitingNavigations = 0;
let liveSearch: ReturnType<typeof createLiveSearch> | undefined;

// Global progress bar instance
let progressBar: ProgressBar | null = null;

const beforeNavigate: NavigationHook[] = [];
const afterNavigate: NavigationHook[] = [];
const beforeSwap: NavigationHook[] = [];
const navigationEnd: NavigationHook[] = [];

function registerNavigationHook(hooks: NavigationHook[], callback: NavigationHook): () => void {
	// A wrapper gives each registration its own unsubscribe identity.
	const entry: NavigationHook = (url, context) => callback(url, context);
	hooks.push(entry);
	return () => {
		const index = hooks.indexOf(entry);
		if (index !== -1) hooks.splice(index, 1);
	};
}

// Expose hooks to register before/after navigation callbacks
export function onBeforeNavigate(callback: NavigationHook): () => void {
	return registerNavigationHook(beforeNavigate, callback);
}

export function onAfterNavigate(callback: NavigationHook): () => void {
	return registerNavigationHook(afterNavigate, callback);
}

export function onBeforeSwap(callback: NavigationHook): () => void {
	return registerNavigationHook(beforeSwap, callback);
}

export function onNavigationEnd(callback: (context: NavigationContext) => void): () => void {
	return registerNavigationHook(navigationEnd, (_url, context) => callback(context));
}

export function startRouter(options?: RouterOptions): void {
	// If not has g-boost attribute, do not start router
	if (!document.querySelector('[g-boost]')) return;
	if (routerStarted) return;
	if (typeof window === 'undefined' || typeof document === 'undefined') return;

	progressBarEnabled = options?.showProgress !== false; // Default to true

	// Initialize progress bar
	if (progressBarEnabled) {
		progressBar = new ProgressBar(progressBarEnabled);
	}

	document.addEventListener('click', onClick);
	document.addEventListener('submit', onSubmit);
	document.addEventListener('mouseover', onMouseOverCapture, true);
	document.addEventListener('mousemove', onPreloadMouseMove, true);
	document.addEventListener('mouseleave', clearPreloadHover);
	window.addEventListener('popstate', onPopState);
	liveSearch = createLiveSearch({
		busy: form => waitingNavigations > 0 || (!!activeNavigation && activeNavigation.searchForm !== form),
		cancel(form) {
			if (activeNavigation?.searchForm === form && !activeNavigation.committing) cancelNavigation(activeNavigation);
		},
		async send(search) {
			// A slow result script can overlap several edits. Wait outside the
			// foreground queue so those edits can still replace one another.
			if (activeNavigation?.searchForm === search.form && activeNavigation.committing) {
				await activeNavigation.done;
				if (!search.current()) return;
			}
			void navigateRequest({
				url: search.url, method: 'GET', search, targetSelector: search.selector,
				changeState: true, replace: search.replace, scroll: false, fresh: true,
				background: true, strictTarget: true, strictSource: true
			});
		}
	});

	if ('scrollRestoration' in history) {
		history.scrollRestoration = 'manual';
	}

	// Cache scripts from initial page to prevent re-execution on first navigation back
	cacheInitialPageScripts();
	rememberResourceUrls(document, document.baseURI);

	routerStarted = true;
	log('[GyosRouter] started');
}

function hasGlobalBoost(): boolean {
	return !!document.body?.hasAttribute('g-boost');
}

function findGlobalOutlet(): HTMLElement | null {
	return document.querySelector('[g-outlet]');
}

function stripInertFallbackContent(root: ParentNode): void {
	root.querySelectorAll('noscript').forEach(element => element.remove());
}

function parseNavigationDocument(html: string): Document {
	// Chromium applies the active page CSP while DOMParser creates response
	// styles. Reconcile their nonce before parsing to avoid transient violations;
	// diffNodes repeats the check before insertion into the live document.
	const doc = new DOMParser().parseFromString(prepareNavigationHtml(html), 'text/html');
	// DOMParser disables scripting and parses noscript children as active markup.
	// A boosted page runs with scripting enabled, so those fallbacks must stay inert.
	stripInertFallbackContent(doc);
	return doc;
}

function resolveTarget(
	trigger?: Element | null,
	targetSelector?: string | null,
	targetOutletIndex?: number | null
): HTMLElement | null {
	if (targetSelector) {
		try {
			const target = document.querySelector(targetSelector);
			if (target instanceof HTMLElement) return target;
		} catch {
			// Invalid historical selectors fall back to normal outlet resolution.
		}
	}
	if (targetOutletIndex !== undefined && targetOutletIndex !== null) {
		const outlet = document.querySelectorAll<HTMLElement>('[g-outlet]')[targetOutletIndex];
		if (outlet) return outlet;
	}
	if (trigger) {
		// If trigger has g-target (value is selector) attribute, use it
		const sel = trigger.getAttribute('g-target');
		if (sel) {
			// If selector matches an element, return it
			const target = document.querySelector(sel);
			if (target instanceof HTMLElement) return target;
		}

		// Else if trigger is inside an outlet, return it
		const outletAncestor = trigger.closest('[g-outlet]');
		if (outletAncestor instanceof HTMLElement) return outletAncestor;
	}

	// Else return global outlet
	const outlet = findGlobalOutlet();
	return outlet instanceof HTMLElement ? outlet : null;
}

function isFullDocument(html: string): boolean {
	return /^\s*(?:<!--[^]*?-->\s*)*(?:<!doctype\s+html\b|<html(?:\s|>))/i.test(html);
}

function saveSnapshot(url: string, html: string, target: Snapshot['target'] = null): void {
	// create HTMLElement by html string to remove scripts and get clean snapshot
	const doc = parseNavigationDocument(html);
	doc.querySelectorAll('#gyos-progress-bar').forEach(node => node.remove());

	// Ignore hash for snapshot keys
	if (url.includes('#')) url = url.split('#')[0];

	// Remove initial scripts to avoid duplication on restore
	Array.from(doc.scripts).forEach(s => {
		if (s.hasAttribute('g-script-once')) s.textContent = '';
	});
	snapshots.set(url, { html: doc.documentElement.outerHTML, fullDocument: isFullDocument(html), target });
	log('[GyosRouter] snapshot saved for', url);
}

function getOutletIndex(root: ParentNode, target: HTMLElement): number | null {
	if (!target.hasAttribute('g-outlet')) return null;
	const index = Array.from(root.querySelectorAll<HTMLElement>('[g-outlet]')).indexOf(target);
	return index === -1 ? null : index;
}

function pickSourceFragment(
	doc: Document,
	target: HTMLElement,
	targetOutletIndex: number | null
): HTMLElement {
	if (target.id) {
		const match = doc.getElementById(target.id);
		if (match instanceof HTMLElement) return match;
	}
	if (targetOutletIndex !== null) {
		const outlet = doc.querySelectorAll<HTMLElement>('[g-outlet]')[targetOutletIndex];
		if (outlet) return outlet;
	}

	const outlet = doc.querySelector('[g-outlet]');
	if (outlet instanceof HTMLElement) return outlet;

	return doc.body as HTMLElement;
}

function cleanupTarget(target: HTMLElement): void {
	// Dispose scopes/effects inside target to avoid leaks before swap
	disposeEffects(target);
}

function canonicalUrl(url: string, includeHash = false): string {
	const parsed = new URL(url, window.location.href);
	if (!includeHash) parsed.hash = '';
	return parsed.href;
}

function createHistoryEntryId(): string {
	return `gyos-${Date.now().toString(36)}-${++historyEntrySequence}`;
}

function ensureCurrentHistoryEntryId(persist = true): string {
	if (currentHistoryEntryId) return currentHistoryEntryId;
	const state = (history.state || {}) as GyosHistoryState;
	currentHistoryEntryId = state.gyosEntryId || createHistoryEntryId();
	if (persist && !state.gyosEntryId) {
		history.replaceState({ ...state, gyosEntryId: currentHistoryEntryId }, '');
	}
	return currentHistoryEntryId;
}

function setHistoryFragment(entryId: string, neighbourId: string, fragment: HTMLElement): void {
	let routes = historyFragments.get(entryId);
	if (!routes) {
		routes = new Map();
		historyFragments.set(entryId, routes);
	}
	routes.set(neighbourId, fragment.cloneNode(true) as HTMLElement);
}

function getHistoryFragment(entryId: string, neighbourId: string): HTMLElement | undefined {
	const fragment = historyFragments.get(entryId)?.get(neighbourId);
	return fragment?.cloneNode(true) as HTMLElement | undefined;
}

function replaceHistoryEntry(url: string, route: RouterHistoryState): string {
	const state = (history.state || {}) as GyosHistoryState;
	const id = ensureCurrentHistoryEntryId(false);
	const changedRegion = Object.values(state.gyosRoutes ?? {}).some(previous =>
		(previous.targetSelector !== null || previous.targetOutletIndex !== null) &&
		(previous.targetSelector !== route.targetSelector || previous.targetOutletIndex !== route.targetOutletIndex)
	);
	if (!changedRegion) {
		history.replaceState({ ...state, gyos: true, gyosEntryId: id }, '', url);
		return id;
	}

	// The old partial route cannot undo a change to a different region. A fresh
	// ID also prevents neighbours from matching their old route on the way out.
	const nextId = createHistoryEntryId();
	history.replaceState({ ...state, gyos: true, gyosEntryId: nextId, gyosRoutes: {} }, '', url);
	currentHistoryEntryId = nextId;
	scrollPositions.delete(id);
	for (const [destination, source] of historyFragmentPairs) {
		if (source === id || destination === id) removeHistoryFragmentPair(source, destination);
	}
	trimFragmentEntryIds();
	return nextId;
}

function removeHistoryFragmentPair(sourceId: string, destinationId: string): void {
	historyFragmentPairs.delete(destinationId);
	for (const [id, peer] of [[sourceId, destinationId], [destinationId, sourceId]]) {
		const fragments = historyFragments.get(id);
		fragments?.delete(peer);
		if (fragments?.size === 0) historyFragments.delete(id);
	}
}

function trimFragmentEntryIds(): void {
	for (const [key, id] of fragmentEntryIds) {
		if (!historyFragments.has(id)) fragmentEntryIds.delete(key);
	}
}

function rememberHistoryFragmentPair(sourceId: string, destinationId: string): void {
	historyFragmentPairs.set(destinationId, sourceId);
	if (historyFragmentPairs.size <= maxHistoryFragmentPairs) return;
	const [oldestDestination, oldestSource] = historyFragmentPairs.entries().next().value!;
	removeHistoryFragmentPair(oldestSource, oldestDestination);
	trimFragmentEntryIds();
}

function pruneForwardFragments(browser: BrowserNavigation, previousForward: BrowserHistoryEntry[]): void {
	if (!previousForward.length) return;
	const remaining = new Set(browser.entries().map(entry => entry.key));
	const discarded = new Set<string>();
	for (const { key } of previousForward) {
		const id = fragmentEntryIds.get(key);
		if (id === undefined || remaining.has(key)) continue;
		fragmentEntryIds.delete(key);
		discarded.add(id);
	}
	if (!discarded.size) return;
	// App-owned pushes can copy a Gyos entry ID into a different browser entry.
	for (const id of fragmentEntryIds.values()) discarded.delete(id);
	for (const [destinationId, sourceId] of historyFragmentPairs) {
		if (discarded.has(destinationId) || discarded.has(sourceId)) {
			removeHistoryFragmentPair(sourceId, destinationId);
		}
	}
	trimFragmentEntryIds();
}

function cloneHistoryTarget(target: HTMLElement): HTMLElement | null {
	// Mounted templates have already consumed event/model attributes and text
	// expressions. A DOM clone cannot recreate their observers. Restore these
	// targets from response HTML (snapshot or fetch) instead of caching inert UI.
	if (getScopeFromElement(target) || Array.from(target.querySelectorAll('*'))
		.some(element => (element as any).__gyos_scope__)) return null;
	const clone = target.cloneNode(true) as HTMLElement;
	clone.querySelectorAll('.gyos-target-spinner').forEach(spinner => spinner.remove());
	return clone;
}

function rememberScrollPosition(entryId: string | null): void {
	if (!entryId) return;
	scrollPositions.set(entryId, {
		x: window.scrollX,
		y: window.scrollY
	});
}

function isActiveNavigation(transaction: NavigationTransaction): boolean {
	return activeNavigation?.id === transaction.id && !transaction.controller.signal.aborted;
}

function assertActiveNavigation(transaction: NavigationTransaction): void {
	if (isActiveNavigation(transaction)) return;
	throw new DOMException('Navigation superseded', 'AbortError');
}

function cancelNavigation(transaction: NavigationTransaction): void {
	transaction.controller.abort();
	if (transaction.interval) {
		clearInterval(transaction.interval);
		transaction.interval = null;
	}
	if (transaction.spinner) {
		hideTargetSpinner(transaction.spinner);
		transaction.spinner = null;
	}
}

function waitForNavigation<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(new DOMException('Navigation superseded', 'AbortError'));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new DOMException('Navigation superseded', 'AbortError'));
		signal.addEventListener('abort', onAbort, { once: true });
		promise.then(
			value => {
				signal.removeEventListener('abort', onAbort);
				resolve(value);
			},
			error => {
				signal.removeEventListener('abort', onAbort);
				reject(error);
			}
		);
	});
}

function consumeViewTransitionRejection(promise: Promise<unknown> | undefined): void {
	// Chrome rejects these when a newer transition skips the current one. The
	// update callback remains the navigation source of truth and is awaited below.
	void promise?.catch(() => undefined);
}

function runNavigationHooks(callbacks: NavigationHook[], url: string, context: NavigationContext): void {
	[...callbacks].forEach(callback => {
		try {
			callback(url, { ...context });
		} catch (error) {
			console.error('[GyosRouter] navigation hook error', error);
		}
	});
}

function mergeFormDataIntoUrl(url: URL, formData: FormData): URL {
	formData.forEach((value, key) => {
		if (typeof value === 'string') {
			url.searchParams.append(key, value);
		} else {
			url.searchParams.append(key, value.name);
		}
	});
	return url;
}

function buildRequest(opts: NavigateOptions): { finalUrl: string; init: RequestInit } {
	const method = (opts.method || 'GET').toUpperCase();
	const headers = new Headers({
		'X-Gyos-Boost': '1',
		Accept: 'text/html,application/xhtml+xml'
	});

	const init: RequestInit = {
		method,
		headers,
		redirect: 'follow',
		mode: 'same-origin'
	};

	let url = new URL(opts.url, window.location.href);

	const isGet = method === 'GET';

	if (opts.formData) {
		// Prefer FormData when provided (files preserved)
		if (isGet) {
			url = mergeFormDataIntoUrl(url, opts.formData);
		} else {
			if (opts.formEncoding === 'application/x-www-form-urlencoded') {
				const encoded = new URLSearchParams();
				opts.formData.forEach((value, name) => encoded.append(name, typeof value === 'string' ? value : value.name));
				init.body = encoded;
			} else init.body = opts.formData;
		}
	} else if (opts.jsonData) {
		const appendParam = (key: string, value: any) => {
			if (typeof value === 'object') {
				url.searchParams.append(key, JSON.stringify(value));
			} else {
				url.searchParams.append(key, String(value));
			}
		};

		if (isGet) {
			Object.entries(opts.jsonData).forEach(([k, v]) => appendParam(k, v));
		} else {
			headers.set('Content-Type', 'application/json');
			init.body = JSON.stringify(opts.jsonData);
		}
	}

	return { finalUrl: url.toString(), init };
}

function discardPreload(key: string): void {
	const entry = preloadCache.get(key);
	preloadCache.delete(key);
	entry?.controller.abort();
}

function clearPreloads(): void {
	clearPreloadHover();
	for (const key of preloadCache.keys()) discardPreload(key);
}

function preload(url: string): void {
	const cacheKey = canonicalUrl(url, true);
	if (preloadCache.has(cacheKey)) return;

	log('[GyosRouter] preloading', cacheKey);
	const controller = new AbortController();
	const request = fetch(cacheKey, {
		headers: {
			'X-Gyos-Boost': '1',
			Accept: 'text/html,application/xhtml+xml'
		},
		signal: controller.signal,
		mode: 'same-origin'
	});
	const entry = { request, controller };
	preloadCache.set(cacheKey, entry);
	request.catch(() => {
		if (preloadCache.get(cacheKey) === entry) preloadCache.delete(cacheKey);
	});
}

async function updateHead(fromDoc: Document, signal?: AbortSignal, currentBaseUrl?: string): Promise<void> {
	const allowedSelector = 'meta, link, style:not(#gyos-transitions), script';
	const currentNodes = Array.from(document.head.querySelectorAll(allowedSelector));
	const nextNodes = Array.from(fromDoc.head.querySelectorAll(allowedSelector));

	await diffNodes(currentNodes, nextNodes, document.head, signal, currentBaseUrl);
}

async function scriptNotInOutletTarget(
	fromDoc: Document,
	target: HTMLElement,
	source: HTMLElement,
	signal?: AbortSignal,
	currentBaseUrl?: string
): Promise<void>
{
	// scripts in current document and it not in target outlet
	const currentScripts = Array.from(document.scripts).filter(s => !target.contains(s) && !document.head.contains(s));
	// scripts in fromDoc and it not in source outlet
	const incomingScripts = Array.from(fromDoc.scripts).filter(s => !source.contains(s) && !fromDoc.head.contains(s));
	
	// Diff and update scripts not in outlet/target
	await diffNodes(currentScripts, incomingScripts, document.body, signal, currentBaseUrl);
}

function resolveIncomingScriptUrls(root: ParentNode, baseUrl: string): void {
	root.querySelectorAll('script[src], link[href]').forEach(node => {
		const attribute = node.tagName === 'SCRIPT' ? 'src' : 'href';
		const source = node.getAttribute(attribute);
		if (source) node.setAttribute(attribute, new URL(source, baseUrl).href);
	});
}

function isNavigableHtmlResponse(response: Response): boolean {
	try {
		if (response.url && new URL(response.url, window.location.href).origin !== window.location.origin) {
			return false;
		}
	} catch {
		return false;
	}

	const disposition = response.headers.get('Content-Disposition') || '';
	if (/\battachment\b/i.test(disposition)) return false;

	const contentType = (response.headers.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
	return contentType === 'text/html' || contentType === 'application/xhtml+xml';
}

function fallbackFromBoost(opts: NavigateOptions, url: string, requestSent: boolean): void {
	const method = (opts.method || 'GET').toUpperCase();
	if (method === 'GET') {
		window.location.href = url;
		return;
	}

	if (!requestSent && opts.form) {
		HTMLFormElement.prototype.submit.call(opts.form);
		return;
	}

	console.error(`[GyosRouter] ${method} navigation could not be boosted; the request will not be replayed.`);
}

async function navigateRequest(opts: NavigateOptions): Promise<void> {
	const finishUnstarted = (signal = opts.signal!) => {
		opts.onEnd?.({ from: currentUrl, url: opts.url, method: opts.method,
			trigger: opts.trigger || null, target: null, form: null, popstate: false,
			signal, status: null, committed: false, fallback: false, outcome: 'aborted' });
	};
	if (opts.signal?.aborted) { finishUnstarted(); return; }
	const ownSearch = opts.search && activeNavigation?.searchForm === opts.search.form;
	if (opts.background && ((activeNavigation && !ownSearch) || waitingNavigations > 0)) {
		const skipped = new AbortController();
		skipped.abort();
		finishUnstarted(skipped.signal);
		return;
	}
	if (!opts.search) liveSearch?.interrupt();
	while (activeNavigation) {
		const previous = activeNavigation;
		if (previous.committing) {
			log('[GyosRouter] Waiting for previous DOM commit');
			// End hooks can request a refresh before this waiter resumes.
			waitingNavigations++;
			try { await (opts.signal ? waitForNavigation(previous.done, opts.signal) : previous.done); }
			catch { finishUnstarted(); return; }
			finally { waitingNavigations--; }
			continue;
		}
		log('[GyosRouter] Cancelling previous navigation');
		cancelNavigation(previous);
		break;
	}

	if (opts.search && !opts.search.current()) return;
	let resolveDone!: () => void;
	const done = new Promise<void>(resolve => { resolveDone = resolve; });
	const transaction: NavigationTransaction = {
		searchForm: opts.search?.form,
		id: ++navigationSequence,
		controller: new AbortController(),
		interval: null,
		spinner: null,
		persistedFocus: null,
		committing: false,
		done,
		resolveDone
	};
	activeNavigation = transaction;
	const abort = () => cancelNavigation(transaction);
	opts.signal?.addEventListener('abort', abort, { once: true });
	if (opts.signal?.aborted) abort();
	const currentBaseUrl = document.baseURI;
	rememberResourceUrls(document, currentBaseUrl);
	const context: NavigationContext = {
		from: currentUrl, url: opts.url, method: opts.method.toUpperCase(),
		trigger: opts.trigger || null, target: null, form: opts.form || null,
		popstate: opts.popstate === true, signal: transaction.controller.signal,
		status: null, committed: false, fallback: false, outcome: null
	};
	const formEvent: BoostFormEventDetail | null = opts.form
		? { form: opts.form, url: opts.url, status: null, outcome: null, committed: false, fallback: false }
		: null;
	const fallback = (url: string, requestSent: boolean) => {
		context.fallback = !opts.background && (context.method === 'GET' || (!requestSent && !!opts.form));
		context.outcome ??= context.fallback ? 'fallback' : 'invalid-response';
		if (!opts.background) fallbackFromBoost(opts, url, requestSent);
	};

	const navigationProgress = opts.background ? null : progressBar;
	const hasTargetSpinner = opts.trigger?.hasAttribute('g-router-spin');

	const setRand = () => {
		if (isActiveNavigation(transaction) && navigationProgress && navigationProgress.getCurrentProgress() < 70) {
			navigationProgress.setProgress(navigationProgress.getCurrentProgress() + Math.random() * 8);
		}
	};

	try {
		assertActiveNavigation(transaction);
		if (formEvent) document.dispatchEvent(new CustomEvent('gyos:form-start', { detail: { ...formEvent } }));
		runNavigationHooks(beforeNavigate, opts.url, context);
		assertActiveNavigation(transaction);
		navigationProgress?.start();

		// popstate already points history at the destination entry. Keep the visible
		// page's position under currentUrl without overwriting that destination state.
		rememberScrollPosition(opts.scrollSourceEntryId ?? currentHistoryEntryId);
		if (!opts.popstate) saveScrollPosition();

		// Pick target element to swap
		let target = resolveTarget(opts.trigger, opts.targetSelector, opts.targetOutletIndex);
		if (opts.strictTarget && (!opts.targetSelector || !target?.matches(opts.targetSelector))) {
			context.outcome = 'invalid-response';
			return; // A queued explicit target disappeared; never broaden the swap.
		}
		context.target = target;
		if (!target) {
			if (isActiveNavigation(transaction)) fallback(opts.url, false);
			return;
		}

		const swapMode = (opts.swapMode || opts.trigger?.getAttribute('g-swap') || 'inner').toLowerCase();
		const removeTriggerAfterCommit = opts.trigger instanceof HTMLElement
			&& opts.trigger.hasAttribute('g-router-remove');
		const destructiveSwap = !['append', 'prepend'].includes(swapMode);
		const isFullOutletNavigation = target === findGlobalOutlet();
		const targetOutletIndex = getOutletIndex(document, target);
		const targetSelector = isFullOutletNavigation
			? null
			: opts.targetSelector || opts.trigger?.getAttribute('g-target') || (target.id ? `#${target.id}` : null);
		const currentHead = opts.currentHead ?? opts.trigger?.hasAttribute('g-current-head') ?? false;
		const routerHistoryState: RouterHistoryState = {
			targetSelector,
			targetOutletIndex: isFullOutletNavigation ? null : targetOutletIndex,
			// History restores a complete saved destination, so additive modes must
			// not be replayed or they would duplicate content on every back/forward.
			swapMode: isFullOutletNavigation ? 'inner' : 'morph',
			currentHead
		};

		// Show spinner in target if g-router-spin is present
		if (hasTargetSpinner) transaction.spinner = showTargetSpinner(target, swapMode);

		const { finalUrl, init } = buildRequest(opts);
		context.url = finalUrl;

		// Add abort signal to request
		init.signal = transaction.controller.signal;

		let html: string | undefined;
		let response: Response | undefined = undefined;
		const urlWithoutHash = canonicalUrl(finalUrl);
		// A URL reached through a partial swap can later be revisited from a
		// different page. Only a complete document can serve another target.
		const snapshotTarget = routerHistoryState.targetSelector ?? routerHistoryState.targetOutletIndex;
		const cached = opts.popstate && !opts.historyFragment ? snapshots.get(urlWithoutHash) : undefined;
		const snapshot = cached?.fullDocument || cached?.target === snapshotTarget ? cached : undefined;
		if (opts.popstate && opts.historyFragment) {
			log('[GyosRouter] restoring history fragment for', finalUrl);
		} else if (snapshot) {
			log('[GyosRouter] restoring snapshot for', finalUrl);
			html = snapshot.html;
		} else {
			// Check preload cache if GET
			const preloadKey = canonicalUrl(finalUrl, true);
			if (opts.fresh) discardPreload(preloadKey);
			const entry = init.method === 'GET' ? preloadCache.get(preloadKey) : undefined;
			if (entry) {
				log('[GyosRouter] using preload cache for', finalUrl);
				const signal = transaction.controller.signal;
				const discard = () => {
					if (preloadCache.get(preloadKey) === entry) discardPreload(preloadKey);
				};
				signal.addEventListener('abort', discard, { once: true });
				try {
					response = await waitForNavigation(entry.request, signal);
					if (response.ok && preloadHover?.url === preloadKey) preloadHover.used = true;
				} catch (error) {
					if ((error as Error).name === 'AbortError') throw error;
					assertActiveNavigation(transaction);
					context.outcome = 'network-error';
					fallback(finalUrl, true);
					return;
				} finally {
					signal.removeEventListener('abort', discard);
					if (preloadCache.get(preloadKey) === entry) preloadCache.delete(preloadKey);
				}
			} else {
				try {
					// Update progress to rand 20 - 30%
					navigationProgress?.setProgress(Math.random() * 10 + 20);

					if (navigationProgress) transaction.interval = setInterval(setRand, 300);

					response = await fetch(finalUrl, init);
					assertActiveNavigation(transaction);
					// A successful write can change HTML at any URL, including after a redirect.
					if (response.ok && init.method !== 'GET') clearPreloads();
					// Update progress to rand 70 - 80% after fetch
					navigationProgress?.setProgress(Math.random() * 10 + 70);
					if (transaction.interval) clearInterval(transaction.interval);
					transaction.interval = null;
				} catch (error) {
					// Check if navigation was cancelled
					if ((error as Error).name === 'AbortError') {
						log('[GyosRouter] Navigation cancelled');
						return;
					}
					context.outcome = 'network-error';
					if (isActiveNavigation(transaction)) fallback(finalUrl, true);
					return;
				}
			}
			assertActiveNavigation(transaction);

			context.status = response?.status ?? null;
			context.url = response?.url || finalUrl;
			const acceptedErrors = (opts.trigger?.getAttribute('g-boost-errors') || '').split(/[\s,]+/);
			const renderHttpError = !!response && response.status >= 400 && response.status <= 599
				&& acceptedErrors.includes(String(response.status));
			if (response && !response.ok) context.outcome = 'http-error';
			if (!response || (!response.ok && !renderHttpError) || !isNavigableHtmlResponse(response)) {
				context.outcome ??= 'invalid-response';
				if (isActiveNavigation(transaction)) fallback(finalUrl, true);
				return;
			}

			html = await response.text();
			assertActiveNavigation(transaction);
		}

		// Parse HTML
		const doc = html
			? parseNavigationDocument(html)
			: document.implementation.createHTMLDocument();
		let restoredSource: HTMLElement | null = null;
		if (opts.staticHistoryFragment && !opts.historyFragment) {
			// An evicted fragment may belong to a different region from a bare
			// response. Let the destination load normally if we cannot match it.
			try {
				if (opts.targetSelector) {
					if (target.matches(opts.targetSelector)) restoredSource = doc.querySelector<HTMLElement>(opts.targetSelector);
				} else if (opts.targetOutletIndex != null && getOutletIndex(document, target) === opts.targetOutletIndex) {
					restoredSource = doc.querySelectorAll<HTMLElement>('[g-outlet]')[opts.targetOutletIndex] ?? null;
				}
			} catch { /* Invalid historical selector goes through native navigation. */ }
			if (!(restoredSource instanceof HTMLElement)) {
				context.outcome = 'invalid-response';
				fallback(response?.url || finalUrl, true);
				return;
			}
		}
		const matchedSource = opts.strictSource && opts.targetSelector
			? doc.querySelector(opts.targetSelector)
			: null;
		if (opts.search && (!opts.search.current() || target !== opts.search.target || response?.redirected ||
			!(matchedSource instanceof HTMLElement))) {
			context.outcome = 'invalid-response';
			return;
		}
		if (opts.strictSource && !(matchedSource instanceof HTMLElement) && isFullDocument(html || '')) {
			context.outcome = 'invalid-response';
			return; // A complete response must identify the requested region before any swap or snapshot.
		}
		// Detached parsing cannot tell whether the live CSP permits an incoming base.
		// Let native navigation enforce base-uri instead of authorizing its URLs ourselves.
		if (doc.querySelector('base[href]') || opts.historyFragment?.querySelector('base[href]')) {
			context.outcome = 'invalid-response';
			fallback(response?.url || finalUrl, true);
			return;
		}
		if (response?.ok && !opts.popstate && target.hasAttribute('g-snapshot')) {
			saveSnapshot(canonicalUrl(response.url || finalUrl), html!, snapshotTarget);
		}
		const syncDocumentAttributes = isFullOutletNavigation && destructiveSwap && !currentHead
			&& !opts.historyFragment && (snapshot?.fullDocument ?? isFullDocument(html || ''));

		// Pick source fragment
		const src = opts.historyFragment || restoredSource || (matchedSource instanceof HTMLElement
			? matchedSource
			: pickSourceFragment(doc, target, targetOutletIndex));
		stripInertFallbackContent(src);
		assertActiveNavigation(transaction);

		// Final URL is response.url because in headers there could be redirects
		// because response.url never include hash, we need to manually merge it
		let targetUrl = response?.url || finalUrl;
		if (finalUrl.includes('#') && response?.url) {
			targetUrl += finalUrl.substring(finalUrl.indexOf('#'));
		}
		resolveIncomingScriptUrls(doc, targetUrl);
		context.url = targetUrl;
		if (opts.historyFragment) resolveIncomingScriptUrls(src, targetUrl);

		const triggerChangesState = opts.trigger?.hasAttribute('g-change-state') || false;
		const keepsCurrentState = opts.trigger?.hasAttribute('g-current-state') || false;
		const redirectedSubmission = opts.method.toUpperCase() !== 'GET' && response?.redirected === true;
		const changesState = context.outcome !== 'http-error' && !keepsCurrentState && (
			opts.changeState === true || triggerChangesState || redirectedSubmission
		);

		const performUpdate = async () => {
			assertActiveNavigation(transaction);
			transaction.committing = true;
			runNavigationHooks(beforeSwap, targetUrl, context);
			assertActiveNavigation(transaction);
			if (opts.search && !opts.search.current()) {
				context.outcome = 'aborted';
				return;
			}
			// Update progress to rand 80 - 90% before swap
			navigationProgress?.setProgress(Math.random() * 10 + 80);
			const outgoingHistoryFragment = changesState && !opts.replace && !isFullOutletNavigation
				? cloneHistoryTarget(target!)
				: null;
			if (outgoingHistoryFragment) routerHistoryState.staticFragment = true;
			let historyEdge: { currentEntryId: string; nextEntryId: string } | null = null;
			let replacedEntryId: string | undefined;
			let committedRoots: Node[] = [];
			let modelDrafts: ReturnType<typeof captureModelDrafts>;
			let stopTrackingDrafts: (() => void) | undefined;
			let releaseForms: (() => void) | undefined;
			let finalized = false;
			const finalizeCommit = () => {
				if (finalized) return;
				finalized = true;
				stopTrackingDrafts?.();
				const mountRoots = committedRoots.filter(
					(root): root is HTMLElement => root instanceof HTMLElement && root.isConnected
				);
				mergePersistIntoLive(target!);
				if (historyEdge) {
					setHistoryFragment(historyEdge.nextEntryId, historyEdge.currentEntryId, target!);
				}
				if (replacedEntryId && context.committed) {
					// A middle entry can be reached from either neighbour. Refresh only
					// its existing fragments, before mount consumes template bindings.
					const fragments = historyFragments.get(replacedEntryId);
					if (fragments) {
						const fragment = cloneHistoryTarget(target!);
						if (fragment) {
							for (const neighbour of fragments.keys()) fragments.set(neighbour, fragment);
						} else historyFragments.delete(replacedEntryId);
					}
				}
				mountWithModelDrafts(modelDrafts, () => mountAll(mountRoots.length > 0 ? mountRoots : undefined));
			};

			if (destructiveSwap) {
				transaction.persistedFocus = trackPersistedFocus(target!);
				detachPersist(target!);
				if (swapMode === 'morph') modelDrafts = captureModelDrafts(target!, () => cleanupTarget(target!));
				else cleanupTarget(target!);
			}

			// Page scripts should observe the destination URL, including scripts in
			// partial responses whose relative sources were normalized above.
			if (changesState) {
				if (opts.replace) {
					replacedEntryId = replaceHistoryEntry(targetUrl, routerHistoryState);
				} else {
					const currentEntryId = ensureCurrentHistoryEntryId(false);
					const nextEntryId = createHistoryEntryId();
					const currentState = (history.state || {}) as GyosHistoryState;
					history.replaceState({
						...currentState,
						gyos: true,
						gyosEntryId: currentEntryId,
						gyosRoutes: {
							...(currentState.gyosRoutes || {}),
							[nextEntryId]: routerHistoryState
						}
					}, '');
					// Browser entry keys distinguish repeated URLs and app-owned entries.
					const browser = (window as Window & { navigation?: BrowserNavigation }).navigation;
					const sourceEntry = browser?.currentEntry;
					const previousForward = sourceEntry && sourceEntry.index >= 0 && browser?.canGoForward && fragmentEntryIds.size
						? browser.entries().slice(sourceEntry.index + 1)
						: [];
					history.pushState({
						gyos: true,
						gyosEntryId: nextEntryId,
						gyosRoutes: { [currentEntryId]: routerHistoryState }
					}, '', targetUrl);
					if (browser) pruneForwardFragments(browser, previousForward);

					// Partial history restores only the changed fragment. Full outlet
					// navigations continue to use complete page snapshots or refetching.
					if (outgoingHistoryFragment) {
						const destinationEntry = browser?.currentEntry;
						if (sourceEntry && destinationEntry && sourceEntry.key !== destinationEntry.key) {
							fragmentEntryIds.set(sourceEntry.key, currentEntryId);
							fragmentEntryIds.set(destinationEntry.key, nextEntryId);
						}
						setHistoryFragment(currentEntryId, nextEntryId, outgoingHistoryFragment);
						rememberHistoryFragmentPair(currentEntryId, nextEntryId);
						historyEdge = { currentEntryId, nextEntryId };
					}
					currentHistoryEntryId = nextEntryId;
				}
			}
			// The global outlet is also the incoming layout root. Keep its node for
			// inner swaps, but update attributes such as g-scope and layout classes.
			try {
				if (syncDocumentAttributes && !document.querySelector('base[href]')) {
					document.head.querySelectorAll('base[target]').forEach(base => base.remove());
					const baseTarget = doc.head.querySelector('base[target]')?.getAttribute('target');
					if (baseTarget != null) {
						const base = document.createElement('base');
						base.target = baseTarget;
						document.head.prepend(base);
					}
				}
					target = await performSwap(target!, src, swapMode, {
					syncRootAttributes: isFullOutletNavigation,
					signal: transaction.controller.signal,
						beforeScripts: async () => {
						if (!isFullOutletNavigation || currentHead) return;
						if (syncDocumentAttributes) {
							for (const name of ['lang', 'dir']) {
								const value = doc.documentElement.getAttribute(name);
								if (value === null) document.documentElement.removeAttribute(name);
								else document.documentElement.setAttribute(name, value);
								}
						}
						const incomingTitle = doc.querySelector('title');
						if (incomingTitle) {
							document.title = incomingTitle.textContent || document.title;
						}
						await updateHead(doc, transaction.controller.signal, currentBaseUrl);
						assertActiveNavigation(transaction);
						},
						onCommitted: (committedTarget, roots) => {
							releaseForms = guardFormMount(committedTarget, roots, transaction.done);
							stopTrackingDrafts = trackDraftEdits(committedTarget, modelDrafts);
							target = committedTarget;
							context.target = committedTarget;
							context.committed = true;
							if (changesState) liveSearch?.committed(opts.search);
							navigationProgress?.reconnect();
							committedRoots = roots;
						}
					});
				context.committed = true;
				assertActiveNavigation(transaction);

				if (isFullOutletNavigation) {
					await scriptNotInOutletTarget(doc, target, src, transaction.controller.signal, currentBaseUrl);
					assertActiveNavigation(transaction);
				}
			} finally {
				// A popstate can abort pending scripts after the DOM has already swapped.
				// Always reconnect persisted islands and mount the committed DOM first.
				try { finalizeCommit(); }
				finally { releaseForms?.(); }
			}

			// Handle scroll after mount scopes
			if (opts.scroll === false) {
				// Explicit refresh/navigation policy keeps the current viewport.
			} else if (changesState) {
				handleScroll(targetUrl, opts.trigger);
			} else if (opts.popstate) {
				handleScroll(targetUrl, opts.trigger, opts.savedScroll);
			} else {
				const state = history.state;
				handleScroll(targetUrl, opts.trigger, state?.scroll);
			}

		};

		// Apply view transition if available
		if (!opts.background && (document as any).startViewTransition) {
			const transition = (document as any).startViewTransition(() => performUpdate());
			consumeViewTransitionRejection(transition?.ready);
			consumeViewTransitionRejection(transition?.finished);
			if (transition?.updateCallbackDone) {
				await transition.updateCallbackDone;
			}
		} else {
			await performUpdate();
		}

		assertActiveNavigation(transaction);
		if (context.outcome === 'aborted') return;
		if (removeTriggerAfterCommit && context.outcome !== 'http-error' && opts.trigger instanceof HTMLElement && opts.trigger.isConnected) {
			disposeEffects(opts.trigger);
			opts.trigger.remove();
		}
		if (hasTargetSpinner) hideTargetSpinner(transaction.spinner);
		transaction.spinner = null;
		context.outcome ??= 'success';
		if (opts.popstate && context.committed) liveSearch?.restore(target);
		runNavigationHooks(afterNavigate, targetUrl, context);
		log('[GyosRouter] navigated to', targetUrl);
		currentUrl = changesState
			? canonicalUrl(targetUrl, true)
			: canonicalUrl(window.location.href, true);
		if (opts.popstate && opts.historyEntryId) {
			currentHistoryEntryId = opts.historyEntryId;
		}
		if (context.committed && isActiveNavigation(transaction)) transaction.persistedFocus?.restore(target!);
	} catch (error) {
		// Check if navigation was cancelled
		if ((error as Error).name === 'AbortError') {
			log('[GyosRouter] Navigation cancelled (outer)');
			return;
		}
		if (isActiveNavigation(transaction)) {
			context.outcome ??= 'error';
			console.error('[GyosRouter] navigation error', error);
			fallback(opts.url, true);
		}
	} finally {
		transaction.persistedFocus?.stop();
		if (transaction.controller.signal.aborted) context.outcome = 'aborted';
		context.outcome ??= 'aborted';
		if (transaction.interval) clearInterval(transaction.interval);
		if (transaction.spinner) hideTargetSpinner(transaction.spinner);
		if (activeNavigation?.id === transaction.id) {
			activeNavigation = null;
			navigationProgress?.complete();
		}
		opts.signal?.removeEventListener('abort', abort);
		transaction.resolveDone();
		if (formEvent) submittingForms.delete(formEvent.form);
		runNavigationHooks(navigationEnd, context.url, context);
		if (formEvent) {
			const { url, status, outcome, committed, fallback } = context;
			document.dispatchEvent(new CustomEvent('gyos:form-end', {
				detail: { ...formEvent, url, status, outcome, committed, fallback }
			}));
		}
		opts.onEnd?.({ ...context });
	}
}

function eligibleAnchorUrl(link: Element): URL | null {
	if (!(link instanceof HTMLAnchorElement) || !link.getAttribute('href')
		|| link.hasAttribute('download') || link.closest('[g-no-boost]')) return null;
	const target = link.getAttribute('target') ?? document.querySelector('base[target]')?.getAttribute('target');
	if (target && target.toLowerCase() !== '_self') return null;

	let url: URL;
	try { url = new URL(link.href); }
	catch { return null; }
	if (!['http:', 'https:'].includes(url.protocol) || url.origin !== location.origin
		|| url.username || url.password) return null;
	// URL.hash is empty for both an absent fragment and a trailing "#".
	if (url.href.includes('#') && canonicalUrl(url.href) === canonicalUrl(location.href)) return null;
	// A page visit would need to remove the outgoing base before inserting
	// relative resources. Let the browser switch documents and enforce base-uri.
	if (document.querySelector('base[href]') && !link.hasAttribute('g-current-head')
		&& !['append', 'prepend'].includes(link.getAttribute('g-swap')?.toLowerCase() || '')) {
		try {
			if (resolveTarget(link) === findGlobalOutlet()) return null;
		} catch { return null; }
	}
	return url;
}

function onClickRouter(element: Element) : void {
	log('[GyosRouter] g-router-link clicked');
	const routerAttr = 'g-router-link';
	const methodAttr = 'g-router-method';
	const paramsAttr = 'g-router-params';
	const allowedMethods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'];
	const url = element.getAttribute(routerAttr);
	const method = element.getAttribute(methodAttr) || 'GET';

	if (!url || !allowedMethods.includes(method.toUpperCase())) return;
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(url, window.location.href);
	} catch {
		return;
	}
	if (parsedUrl.origin !== window.location.origin) return;

	try {
		const scope = getScopeFromElement(element as HTMLElement);
		const jsonData = evaluateExpression(
			decodeURIComponent(element.getAttribute(paramsAttr) || '')
		, scope, false);

		// The default changeState is false, as this is commonly used for: load more, infinite scroll, etc.
		navigateRequest({
			url: parsedUrl.toString(), method, trigger: element, jsonData, changeState: false
		});
	} catch (error) {
		console.error('[GyosRouter] g-router-link navigation error, falling back', error);
		return; // this case not link (tag a) or form so do nothing
	}
}

function onClick(event: MouseEvent): void {
	if (event.defaultPrevented) return;
	if (event.button !== 0) return;
	if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

	const target = event.target as Element | null;
	if (!target) return;

	// If has attribute g-router-link, treat as boost link
	const hasRouterLink = target.closest('[g-router-link]');

	if (hasRouterLink) {
		if (hasRouterLink.closest('[g-no-boost]')) return;
		event.preventDefault();
		onClickRouter(hasRouterLink as Element);
		return;
	}

	const link = target.closest('a');
	if (!link || !(link.hasAttribute('g-boost') || hasGlobalBoost())) return;
	const url = eligibleAnchorUrl(link);
	if (!url) return;

	event.preventDefault();
	// The default changeState is true, as this is commonly used for: navigation, etc.
	navigateRequest({ url: url.toString(), method: 'GET', trigger: link, changeState: true });
}

function onMouseOverCapture(event: MouseEvent): void {
	const link = event.target instanceof Element ? event.target.closest('a[g-preload]') : null;
	if (!link) return;

	const url = eligibleAnchorUrl(link);
	if (!url) return;
	const hover = preloadHover;
	if (hover?.used && hover.url === url.href && (
		(event.clientX === hover.x && event.clientY === hover.y) ||
		(event.relatedTarget instanceof Node && link.contains(event.relatedTarget))
	)) return;

	preloadHover = { url: url.href, x: event.clientX, y: event.clientY, used: false };
	preload(url.href);
}

function onPreloadMouseMove(event: MouseEvent): void {
	const hover = preloadHover;
	// The browser can retarget mouse events after a swap with the pointer still in place.
	if (!hover || (event.clientX === hover.x && event.clientY === hover.y)) return;
	const link = event.target instanceof Element ? event.target.closest('a[g-preload]') : null;
	if (!(link instanceof HTMLAnchorElement) || link.href !== hover.url) {
		clearPreloadHover();
		return;
	}
	hover.x = event.clientX;
	hover.y = event.clientY;
}

function clearPreloadHover(): void {
	preloadHover = undefined;
}

function onSubmit(event: Event): void {
	if (event.target instanceof HTMLFormElement && liveSearch?.submit(event, event.target)) return;
	if (event.defaultPrevented) return;

	const form = event.target as HTMLFormElement | null;
	if (!form || form.tagName.toLowerCase() !== 'form') return;

	if (form.closest('[g-no-boost]')) return;
	if (!(form.hasAttribute('g-boost') || hasGlobalBoost())) return;
	if (shouldDeferToFormValidation(form)) return;

	const submitter = (event as SubmitEvent).submitter;
	const override = (name: string) => submitter?.getAttribute(`form${name}`) ?? form.getAttribute(name);
	const target = override('target') ?? document.querySelector('base[target]')?.getAttribute('target');
	const declaredMethod = (override('method') || 'GET').toUpperCase();
	const method = ['GET', 'POST', 'DIALOG'].includes(declaredMethod) ? declaredMethod : 'GET';
	const formEncoding = override('enctype')?.toLowerCase();
	if ((target && target.toLowerCase() !== '_self') || method === 'DIALOG' || formEncoding === 'text/plain') return;
	if (!resolveTarget(form)) return;
	// Image submitters carry click coordinates which SubmitEvent does not expose.
	if (submitter instanceof HTMLInputElement && submitter.type === 'image') return;
	let url: URL;
	try { url = new URL(override('action') || window.location.href, document.baseURI); }
	catch { return; }
	if (url.origin !== window.location.origin) return;
	event.preventDefault();
	if (submittingForms.has(form)) return;
	const formData = new FormData(form, submitter as HTMLButtonElement | HTMLInputElement | null);
	submittingForms.add(form);
	void navigateRequest({ url: url.toString(), method, trigger: form, form, formData, formEncoding, changeState: method === 'GET' });
}

function onPopState(event: PopStateEvent): void {
	liveSearch?.interrupt();
	const url = window.location.href;
	const sourceEntryId = currentHistoryEntryId;
	const destinationState = (event.state || {}) as GyosHistoryState;
	const destinationEntryId = destinationState.gyosEntryId || null;
	const routerState = sourceEntryId
		? destinationState.gyosRoutes?.[sourceEntryId]
		: undefined;

	// Hash-only history changes belong to the browser and do not require a fetch.
	if (canonicalUrl(url) === canonicalUrl(currentUrl) && (!destinationEntryId || destinationEntryId === sourceEntryId)) {
		currentUrl = canonicalUrl(url, true);
		currentHistoryEntryId = destinationEntryId || sourceEntryId;
		return;
	}

	event.preventDefault();
	// The browser changes location before popstate fires. Stop any pending page
	// script immediately, then let navigateRequest() wait for its DOM finalizer.
	if (activeNavigation?.committing) cancelNavigation(activeNavigation);
	// The browser has already moved to the destination history entry. Keep the
	// router's entry pointer aligned before any restored page script can navigate.
	currentHistoryEntryId = destinationEntryId;
	// No snapshot, do a normal navigation without changing history (changeState: false)
	navigateRequest({
		url,
		method: 'GET',
		replace: true,
		changeState: false,
		popstate: true,
		savedScroll: (destinationEntryId ? scrollPositions.get(destinationEntryId) : undefined) || destinationState.scroll,
		targetSelector: routerState?.targetSelector,
		targetOutletIndex: routerState?.targetOutletIndex,
		swapMode: routerState?.swapMode,
		currentHead: routerState?.currentHead,
		staticHistoryFragment: routerState?.staticFragment,
		historyFragment: sourceEntryId && destinationEntryId
			? getHistoryFragment(destinationEntryId, sourceEntryId)
			: undefined,
		historyEntryId: destinationEntryId,
		scrollSourceEntryId: sourceEntryId
	});
}

function resetRouterState(): void {
	liveSearch?.dispose();
	liveSearch = undefined;
	document.removeEventListener('click', onClick);
	document.removeEventListener('submit', onSubmit);
	document.removeEventListener('mouseover', onMouseOverCapture, true);
	document.removeEventListener('mousemove', onPreloadMouseMove, true);
	document.removeEventListener('mouseleave', clearPreloadHover);
	window.removeEventListener('popstate', onPopState);
	if (activeNavigation) cancelNavigation(activeNavigation);
	activeNavigation = null;
	navigationSequence = 0;
	historyEntrySequence = 0;
	routerStarted = false;
	progressBar = null;
	progressBarEnabled = true;
	snapshots.clear();
	clearPreloads();
	scrollPositions.clear();
	historyFragments.clear();
	historyFragmentPairs.clear();
	fragmentEntryIds.clear();
	currentUrl = canonicalUrl(window.location.href, true);
	currentHistoryEntryId = (history.state as GyosHistoryState | null)?.gyosEntryId || null;
	beforeNavigate.length = 0;
	afterNavigate.length = 0;
	beforeSwap.length = 0;
	navigationEnd.length = 0;
}

// Expose minimal internals for tests (not part of public API)
export const __routerTest = {
	navigate: navigateRequest,
	saveSnapshot,
	snapshots,
	preloadCache,
	resetRouterState
};
