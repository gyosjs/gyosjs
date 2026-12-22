import { isInIgnoredTree } from '../utils/helpers';

const managedForms = new WeakSet<HTMLFormElement>();
const approvedSubmissions = new WeakSet<HTMLFormElement>();
const pendingMounts = new WeakMap<HTMLFormElement, Promise<void>>();

export function pendingFormMount(form: HTMLFormElement): Promise<void> | undefined {
	return pendingMounts.get(form);
}

// During script loading a surviving form has only part of its validator list.
// Newly inserted forms have no submit listener at all until they mount.
export function guardFormMount(target: HTMLElement, roots: Node[], done: Promise<void>): () => void {
	const owner = target.closest('form');
	if (owner && managedForms.has(owner)) pendingMounts.set(owner, done);
	const blockUnmounted = (event: Event) => {
		const form = event.target;
		if (!(form instanceof HTMLFormElement) || !form.hasAttribute('g-form') || managedForms.has(form) ||
			!roots.some(root => root.contains(form)) || isInIgnoredTree(form)) return;
		event.preventDefault();
		event.stopImmediatePropagation();
	};
	target.addEventListener('submit', blockUnmounted, true);
	return () => {
		target.removeEventListener('submit', blockUnmounted, true);
		if (owner && pendingMounts.get(owner) === done) pendingMounts.delete(owner);
	};
}

// Coordinates the form capture validator with the Router's document listener
// without exposing state on application elements.

export function registerValidatedForm(form: HTMLFormElement): void {
	managedForms.add(form);
}

export function unregisterValidatedForm(form: HTMLFormElement): void {
	managedForms.delete(form);
	approvedSubmissions.delete(form);
}

export function approveNextFormSubmission(form: HTMLFormElement): void {
	approvedSubmissions.add(form);
}

export function cancelApprovedFormSubmission(form: HTMLFormElement): void {
	approvedSubmissions.delete(form);
}

export function shouldDeferToFormValidation(form: HTMLFormElement): boolean {
	if (!managedForms.has(form)) return false;
	if (approvedSubmissions.has(form)) {
		approvedSubmissions.delete(form);
		return false;
	}
	return true;
}
