/**
 * Reactive attribute bindings (:class, :style, :aria-*, :data-*, and custom attributes).
 */
import { evaluateExpression } from './expression';
import { getScopeFromElement } from '../core/scope-registry';
import { isInIgnoredTree, DEBUG } from '../utils/helpers';
import { queueReactiveEffect } from './effect-queue';
import { syncRadioModel } from './model';

interface ClassBindingState {
	staticClasses: Set<string>;
	dynamicClasses: Set<string>;
}

interface StyleValue {
	priority: string;
	value: string;
}

interface StyleBindingState {
	staticStyles: Map<string, StyleValue>;
	dynamicProperties: Set<string>;
}

function createClassBindingState(el: HTMLElement): ClassBindingState {
	return {
		staticClasses: new Set(el.classList),
		dynamicClasses: new Set()
	};
}

function handleClassBinding(el: HTMLElement, value: unknown, state: ClassBindingState): void {
	const nextClasses = new Set<string>();
	const remove = new Set<string>();
	if (typeof value === 'string') {
		for (const token of value.split(/\s+/)) if (token) nextClasses.add(token);
	} else if (value && typeof value === 'object') {
		for (const [className, condition] of Object.entries(value)) {
			const target = condition ? nextClasses : remove;
			for (const token of className.split(/\s+/)) if (token) target.add(token);
		}
	}

	for (const className of state.dynamicClasses) {
		if (!state.staticClasses.has(className)) remove.add(className);
	}
	// Overlapping object keys can mention a class both ways. A truthy
	// mention wins, without removing and re-adding an already present token.
	const stale = [...remove].filter(token => !nextClasses.has(token) && el.classList.contains(token));
	const missing = [...nextClasses].filter(token => !el.classList.contains(token));
	if (stale.length) el.classList.remove(...stale);
	if (missing.length) el.classList.add(...missing);

	state.dynamicClasses = nextClasses;
}

function readStyleValues(style: CSSStyleDeclaration): Map<string, StyleValue> {
	const values = new Map<string, StyleValue>();
	for (let index = 0; index < style.length; index++) {
		const property = style.item(index);
		values.set(property, {
			priority: style.getPropertyPriority(property),
			value: style.getPropertyValue(property)
		});
	}
	return values;
}

function normalizeStyleProperty(property: string): string {
	if (property.startsWith('--')) return property;
	if (property.includes('-')) return property.toLowerCase();
	return property.replace(/[A-Z]/g, match => `-${match.toLowerCase()}`);
}

function styleValuesFromBinding(value: unknown): {
	mentioned: Set<string>;
	values: Map<string, StyleValue>;
} {
	const scratch = document.createElement('div').style;
	const mentioned = new Set<string>();

	if (typeof value === 'string') {
		scratch.cssText = value;
	} else if (value && typeof value === 'object') {
		let cleared: CSSStyleDeclaration | undefined;
		for (const [property, propertyValue] of Object.entries(value)) {
			const normalized = normalizeStyleProperty(property);
			if (propertyValue != null && propertyValue !== false && propertyValue !== '') {
				scratch.setProperty(normalized, String(propertyValue));
			} else {
				scratch.removeProperty(normalized);
				// Expand explicit clears using the same longhands as live CSS.
				cleared ??= document.createElement('div').style;
				cleared.setProperty(normalized, 'initial');
			}
		}
		if (cleared) for (let i = 0; i < cleared.length; i++) mentioned.add(cleared.item(i));
	}

	// Browsers can enumerate margin as four independent properties. Remember
	// each one so its own initial value and priority can later be restored.
	const values = readStyleValues(scratch);
	for (const property of values.keys()) mentioned.add(property);
	return { mentioned, values };
}

function createStyleBindingState(el: HTMLElement): StyleBindingState {
	return {
		staticStyles: readStyleValues(el.style),
		dynamicProperties: new Set()
	};
}

function writeStyle(style: CSSStyleDeclaration, property: string, next?: StyleValue): void {
	if (!next) {
		if (style.getPropertyValue(property) !== '') style.removeProperty(property);
	} else if (style.getPropertyValue(property) !== next.value || style.getPropertyPriority(property) !== next.priority) {
		style.setProperty(property, next.value, next.priority);
	}
}

function handleStyleBinding(el: HTMLElement, value: unknown, state: StyleBindingState): void {
	const next = styleValuesFromBinding(value);
	for (const property of state.dynamicProperties) {
		if (!next.mentioned.has(property)) writeStyle(el.style, property, state.staticStyles.get(property));
	}
	for (const property of next.mentioned) {
		writeStyle(el.style, property, next.values.get(property));
	}
	state.dynamicProperties = next.mentioned;
}

const booleanAttributes = new Set([
	'allowfullscreen', 'async', 'autofocus', 'autoplay', 'checked', 'controls',
	'defer', 'disabled', 'formnovalidate', 'hidden', 'inert', 'ismap', 'itemscope',
	'loop', 'multiple', 'muted', 'nomodule', 'novalidate', 'open', 'playsinline',
	'readonly', 'required', 'reversed', 'selected'
]);
const booleanPropertyNames: Record<string, string> = {
	allowfullscreen: 'allowFullscreen',
	formnovalidate: 'formNoValidate',
	ismap: 'isMap',
	itemscope: 'itemScope',
	nomodule: 'noModule',
	novalidate: 'noValidate',
	playsinline: 'playsInline',
	readonly: 'readOnly'
};
const urlAttributes = new Set(['action', 'background', 'cite', 'formaction', 'href', 'poster', 'src', 'xlink:href']);
const activeUrlElements = new Set(['BASE', 'EMBED', 'IFRAME', 'LINK', 'OBJECT', 'SCRIPT']);

function isAllowedBindingName(attrName: string): boolean {
	const normalized = attrName.toLowerCase();
	if (!normalized || normalized.startsWith('@') || normalized.startsWith(':') || normalized.startsWith('*')) return false;
	if (/^on/i.test(normalized) || normalized === 'srcdoc' || normalized === 'xmlns') return false;
	return !normalized.startsWith('g-') && !normalized.startsWith('gd-') && !normalized.startsWith('gm-');
}

function isSafeBoundUrl(element: HTMLElement, attrName: string, value: unknown): boolean {
	if (!urlAttributes.has(attrName)) {
		return !(attrName === 'data' && element.tagName === 'OBJECT');
	}
	if (value === null || value === undefined || value === false) return true;
	if (activeUrlElements.has(element.tagName)) return false;

	const normalized = String(value).trim().replace(/[\u0000-\u0020]+/g, '').toLowerCase();
	if (normalized.startsWith('javascript:') || normalized.startsWith('vbscript:')) return false;
	if (!normalized.startsWith('data:')) return true;
	return attrName === 'src'
		&& element instanceof HTMLImageElement
		&& /^data:image\/(?:png|gif|jpe?g|webp|avif);base64,/i.test(normalized);
}

function syncBooleanProperty(element: HTMLElement, attrName: string, value: boolean): void {
	const propertyName = booleanPropertyNames[attrName] || attrName;
	if (propertyName in element) {
		try {
			if ((element as any)[propertyName] !== value) (element as any)[propertyName] = value;
		} catch {
			// Some reflected DOM properties are read-only in older engines.
		}
	}
}

function applyAttributeBinding(element: HTMLElement, rawAttrName: string, value: unknown): void {
	const attrName = rawAttrName.toLowerCase();
	if (!isAllowedBindingName(attrName)) {
		element.removeAttribute(attrName);
		DEBUG() && console.warn(`[GyosJS] Blocked unsafe :${attrName} binding`);
		return;
	}
	if (!isSafeBoundUrl(element, attrName, value)) {
		element.removeAttribute(attrName);
		DEBUG() && console.warn(`[GyosJS] Blocked unsafe :${attrName} URL`);
		return;
	}

	if (booleanAttributes.has(attrName)) {
		const enabled = Boolean(value);
		element.toggleAttribute(attrName, enabled);
		syncBooleanProperty(element, attrName, enabled);
		return;
	}

	if (value === null || value === undefined || (value === false && !attrName.startsWith('aria-') && !attrName.startsWith('data-'))) {
		element.removeAttribute(attrName);
		return;
	}

	const stringValue = String(value);
	if (attrName === 'value' && 'value' in element) {
		// Compare the live control, not a cached expression: user edits and
		// external DOM changes still need reconciliation on the next update.
		if ((element as HTMLInputElement).value !== stringValue) {
			(element as HTMLInputElement).value = stringValue;
		}
	}
	if (element.getAttribute(attrName) !== stringValue) element.setAttribute(attrName, stringValue);
}

function boundAttributes(element: Element): Attr[] {
	return Array.from(element.attributes).filter(attribute => attribute.name.startsWith(':'));
}

export function processBindings(element: HTMLElement, scope: any): void {
	if (isInIgnoredTree(element)) return;
	if (element.hasAttribute('*if') || element.hasAttribute('*for')) return;

	for (const attribute of boundAttributes(element)) {
		const attrName = attribute.name.slice(1);
		const expression = attribute.value;
		const classState = attrName === 'class' ? createClassBindingState(element) : undefined;
		const styleState = attrName === 'style' ? createStyleBindingState(element) : undefined;
		queueReactiveEffect(element, () => {
			const currentScope = getScopeFromElement(element) || scope;
			const value = evaluateExpression(expression, currentScope);
			if (attrName === 'class') handleClassBinding(element, value, classState!);
			else if (attrName === 'style') handleStyleBinding(element, value, styleState!);
			else {
				applyAttributeBinding(element, attrName, value);
				if (attrName === 'value') syncRadioModel(element);
			}
		});
	}
}
