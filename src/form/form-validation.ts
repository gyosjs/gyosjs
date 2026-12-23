/**
 * Form Validation Directives
 * Provides g-form, g-validate, and g-errors directives for reactive form validation
 */
import { effect, signal } from '../reactivity/signal';
import type { Signal } from '../types';
import { validate } from './validator';
import { flushFormModels } from '../template/model';
import { disposeNode } from '../template/cleanup';
import { hasUnsafePropertyPath, isInIgnoredTree } from '../utils/helpers';
import {
    approveNextFormSubmission,
    cancelApprovedFormSubmission,
    pendingFormMount,
    registerValidatedForm,
    unregisterValidatedForm
} from './form-submission';

/**
 * Form validation state with typed signals
 * Stores validation errors and computed state for each form
 */
interface FormState {
    errors: Signal<Record<string, string | null>>;
    touched: Signal<Record<string, boolean>>;
    $invalid: Signal<boolean>;
    $valid: Signal<boolean>;
    $dirty: Signal<boolean>;
    $pristine: Signal<boolean>;
    validateAll?: () => Promise<boolean>;
}

const formStates = new WeakMap<HTMLFormElement, FormState>();
type Values = Record<string, string>;
interface FieldValidator {
    run: (values: Values) => Promise<void>;
    current: (values: Values) => boolean;
}
const formValidators = new WeakMap<HTMLFormElement, FieldValidator[]>();
const validationFieldKey = Symbol('gyos.validation-field');

// A keyed morph may reuse the clicked button for a different operation.
// Compare the effective submission attributes as well as element identity.
function submissionIntent(form: HTMLFormElement, button?: HTMLButtonElement | HTMLInputElement): string {
    const override = (name: string) => button?.getAttribute('form' + name) ?? form.getAttribute(name);
    return JSON.stringify([
        button?.name, button?.value, button?.type, button?.formNoValidate,
        override('action'), override('method'), override('target'), override('enctype')
    ]);
}

function getFieldName(el: Element): string {
    const storedName = (el as any)[validationFieldKey];
    if (storedName) return storedName;

    const modelAttr = Array.from(el.attributes).find(attr =>
        attr.name === 'g-model' || attr.name.startsWith('g-model.')
    );
    return modelAttr?.value || el.getAttribute('name') || (el as HTMLElement).id;
}

function getControlValue(
    el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
    form: HTMLFormElement
): string {
    if (!(el instanceof HTMLInputElement)) return el.value;
    if (el.type === 'checkbox') return el.checked ? el.value : '';
    if (el.type !== 'radio') return el.value;

    const fieldName = getFieldName(el);
    const checked = Array.from(form.querySelectorAll<HTMLInputElement>('input[type="radio"]')).find(candidate => {
        if (isInIgnoredTree(candidate) || !candidate.checked) return false;
        if (el.name && candidate.name === el.name) return true;
        return getFieldName(candidate) === fieldName;
    });
    return checked?.value ?? '';
}

function readValues(form: HTMLFormElement): Values {
    const values: Values = Object.create(null);
    for (const input of form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input, textarea, select')) {
        if (isInIgnoredTree(input)) continue;
        const name = getFieldName(input);
        if (name) values[name] = getControlValue(input, form);
    }
    return values;
}

function sameValues(previous: Values, next: Values): boolean {
    const keys = Object.keys(previous);
    return keys.length === Object.keys(next).length && keys.every(key => previous[key] === next[key]);
}

/**
 * Get or create form validation state
 */
function getFormState(form: HTMLFormElement): FormState {
    if (!formStates.has(form)) {
        // Create reactive state using signals
        formStates.set(form, {
            errors: signal({}),
            touched: signal({}),
            $invalid: signal(false),
            $valid: signal(true),
            $dirty: signal(false), // dirty when any field touched
            $pristine: signal(true) // pristine when no fields touched
        });
    }
    return formStates.get(form)!;
}

/**
 * Update form computed properties
 * Only updates when values actually change
 */
function updateFormState(state: FormState): void {
    const errors = state.errors.value;
    const touched = state.touched.value;

    const hasErrors = Object.values(errors).some(error => error !== null);
    const anyTouched = Object.values(touched).some(t => t);

    // Only update if changed
    if (state.$invalid.value !== hasErrors) {
        state.$invalid.value = hasErrors;
        state.$valid.value = !hasErrors;
    }

    if (state.$dirty.value !== anyTouched) {
        state.$dirty.value = anyTouched;
        state.$pristine.value = !anyTouched;
    }
}

/**
 * Process g-form directive
 * Binds form validation state to scope
 * 
 * @example
 * <form g-form="formData">
 *   <button :disabled="formData.$invalid">Submit</button>
 * </form>
 */
export function processFormDirective(form: HTMLFormElement, scope: any): void {
    const formName = form.getAttribute('g-form');
    if (!formName || hasUnsafePropertyPath(formName)) return;

    form.removeAttribute('g-form');

    const state = getFormState(form);
    registerValidatedForm(form);
    let active = true;

    const fieldsAreCurrent = () => {
        if (pendingFormMount(form)) return false;
        const values = readValues(form);
        return (formValidators.get(form) || []).every(field => field.current(values));
    };

    const validateAll = async (): Promise<boolean> => {
        while (active) {
            const mounting = pendingFormMount(form);
            if (mounting) {
                await mounting;
                continue;
            }
            const validators = [...(formValidators.get(form) || [])];
            const touchedObj = { ...state.touched.value };
            Object.keys(touchedObj).forEach(fieldName => {
                touchedObj[fieldName] = true;
            });

            state.touched.value = touchedObj;

            // A fast field can change after its own check has finished, while
            // another validator is still waiting. Only rerun affected checks.
            let pending = validators;
            let values = readValues(form);
            while (true) {
                await Promise.all(pending.map(field => field.run(values)));
                if (!active) return false;
                if (pendingFormMount(form)) break;
                const current = formValidators.get(form) || [];
                if (current.length !== validators.length || current.some((field, index) => field !== validators[index])) {
                    break; // Restart with the new controls and touch them too.
                }
                values = readValues(form);
                pending = validators.filter(field => !field.current(values));
                if (pending.length === 0) {
                    updateFormState(state);
                    return !state.$invalid.value;
                }
            }
        }
        return false;
    };

    state.validateAll = validateAll;

    // Directly assign signals to scope properties
    // Scope will wrap these in signals automatically during component mounting
    const formStateObj: any = {
        errors: state.errors,
        touched: state.touched,
        $invalid: state.$invalid,
        $valid: state.$valid,
        $dirty: state.$dirty,
        $pristine: state.$pristine,
        validateAll: validateAll
    };

    if (!(formName in scope)) {
        scope[formName] = formStateObj;
    } else {
        // Merge signals into existing object
        Object.assign(scope[formName], formStateObj);
    }

    let replayingSubmission = false;
    let validatingSubmission = false;
    let replayScheduled = false;
    let replayTimer: ReturnType<typeof setTimeout> | undefined;

    // Hold the first submit while validation runs, then replay a normal submit
    // so MPA Boost, native navigation, and user submit listeners keep working.
    const submitListener = async (e: Event) => {
        if (replayingSubmission) {
            replayingSubmission = false;
            return;
        }

        e.preventDefault();
        e.stopImmediatePropagation();

        if (validatingSubmission || replayScheduled) return;
        validatingSubmission = true;

        try {
            const submitMethod = form.getAttribute('g-submit');
            const submitter = typeof SubmitEvent !== 'undefined' && e instanceof SubmitEvent && (
                e.submitter instanceof HTMLButtonElement || e.submitter instanceof HTMLInputElement
            ) ? e.submitter : undefined;
            const intent = submissionIntent(form, submitter);
            const sameSubmission = () => form.getAttribute('g-submit') === submitMethod &&
                submissionIntent(form, submitter) === intent &&
                (!submitter || (submitter.form === form && !submitter.matches(':disabled') &&
                    (submitter.type === 'submit' || submitter.type === 'image')));
            const isValid = await validateAll();

            if (!active || !isValid || !fieldsAreCurrent() || !sameSubmission()) return;

            // If not defined, replay through the normal submit event pipeline.
            if (!submitMethod) {
                // Browsers ignore a re-entrant requestSubmit while the original
                // submission algorithm is still finishing. Replay in the next task.
                replayScheduled = true;
                replayTimer = setTimeout(() => {
                    replayScheduled = false;
                    replayTimer = undefined;
                    if (!active || state.$invalid.value || !fieldsAreCurrent() || !sameSubmission()) return;

                    approveNextFormSubmission(form);
                    replayingSubmission = true;
                    try {
                        // A named control may mask the method. Preserve callable
                        // overrides, including application-provided polyfills.
                        const submit = typeof form.requestSubmit === 'function'
                            ? form.requestSubmit : HTMLFormElement.prototype.requestSubmit;
                        submit.call(form, submitter);
                    } finally {
                        // requestSubmit dispatches synchronously. If native validation or
                        // another listener stopped it, do not leak approval state.
                        if (replayingSubmission) {
                            replayingSubmission = false;
                        }
                        cancelApprovedFormSubmission(form);
                    }
                }, 0);
                return;
            }

            // Trigger custom submit handler if exists
            const submitHandler = (scope as any)[submitMethod];
            if (typeof submitHandler === 'function') {
                flushFormModels(form);
                if (active) submitHandler.call(scope);
            }
        } finally {
            validatingSubmission = false;
        }
    };
    form.addEventListener('submit', submitListener, true);

    if (!(form as any).__gyos_effects__) {
        (form as any).__gyos_effects__ = [];
    }
    (form as any).__gyos_effects__.push(() => {
        active = false;
        if (replayTimer !== undefined) clearTimeout(replayTimer);
        replayScheduled = false;
        form.removeEventListener('submit', submitListener, true);
        unregisterValidatedForm(form);
        formStates.delete(form);
        formValidators.delete(form);
    });
}

/**
 * Process g-validate directive on input elements
 * Validates input value against rules and updates form state
 * 
 * @example
 * <input g-model="email" g-validate="required|email">
 * <input g-model="password" g-validate="required|minLength(8)|password">
 */
export function processValidateDirective(el: HTMLElement): void {
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)) {
        return;
    }

    const rules = el.getAttribute('g-validate');
    if (!rules) return;

    el.removeAttribute('g-validate');

    // Get field name from g-model attribute
    const modelAttr = getFieldName(el);
    if (!modelAttr) return;
    (el as any)[validationFieldKey] = modelAttr;

    // Find parent form
    const form = el.closest('form');
    if (!form) return;

    const state = getFormState(form);

    // Initialize error state - direct mutation
    state.errors.value[modelAttr] = null;
    state.touched.value[modelAttr] = false;

    let active = true;
    let generation = 0;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let latestValidation: Promise<void> = Promise.resolve();
    // Each control publishes only its newest result. validateAll also waits for
    // a newer validation that superseded the request it originally started.
    let completed = -1;
    let checkedValue: string;
    let checkedContext: Values | undefined;
    const runValidation = async (values: Values) => {
        if (!active) return;
        const request = ++generation;
        const value = getControlValue(el, form);

        // Rules like same(password) and custom cross-field validators consume
        // the form snapshot. Independent validators only depend on their value.
        let context: Values | undefined;
        let error: string | null;
        try {
            error = await validate(value, rules, {
                field: modelAttr,
                get form() { return context ??= { ...values }; }
            });
        } catch (cause) {
            console.error('[GyosJS] Field validation failed:', cause);
            error = 'Validation failed. Please try again.';
        }
        if (!active) return;
        if (request !== generation) { await latestValidation; return; }
        // Input may have changed while its debounce timer has not fired yet.
        // A submit must validate the current value before publishing approval.
        if (value !== getControlValue(el, form)) { await validateField(); return; }
        completed = request;
        checkedValue = value;
        checkedContext = context ? values : undefined;

        // Update errors - only if changed
        const currentErrors = state.errors.value;

        if (currentErrors[modelAttr] !== error) {
            currentErrors[modelAttr] = error;
            // Trigger reactivity by reassigning
            state.errors.value = { ...currentErrors };
            updateFormState(state);
        }
    };
    const validateField = (values = readValues(form)) => {
        clearTimeout(timeout);
        timeout = undefined;
        latestValidation = runValidation(values);
        return latestValidation;
    };

    // Register validator for validateAll
    if (!formValidators.has(form)) {
        formValidators.set(form, []);
    }
    // A validator belongs to the application and may never settle. Release
    // only this field's validateAll callers on disposal. The form then checks
    // its current controls after the remaining live validators finish.
    const waiters = new Set<() => void>();
    const field: FieldValidator = {
        run: values => new Promise<void>((resolve, reject) => {
            waiters.add(resolve);
            validateField(values).then(resolve, reject).then(() => waiters.delete(resolve));
        }),
        current: values => completed === generation && checkedValue === getControlValue(el, form)
            && (!checkedContext || sameValues(checkedContext, values))
    };
    formValidators.get(form)!.push(field);

    // Mark as touched on blur
    const blurListener = () => {
        const touchedObj = state.touched.value;

        if (!touchedObj[modelAttr]) {
            touchedObj[modelAttr] = true;
            state.touched.value = { ...touchedObj };
            updateFormState(state);
        }

        validateField();
    };
    el.addEventListener('blur', blurListener);

    // Validate on input (with debounce)
    const inputListener = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => {
            validateField();
        }, 300);
    };
    el.addEventListener('input', inputListener);

    if (!(el as any).__gyos_effects__) {
        (el as any).__gyos_effects__ = [];
    }
    (el as any).__gyos_effects__.push(() => {
        active = false;
        generation++;
        for (const finish of waiters) finish();
        waiters.clear();
        delete (el as any)[validationFieldKey];
        const validators = formValidators.get(form);
        const index = validators?.indexOf(field) ?? -1;
        if (index !== -1) validators!.splice(index, 1);
        const sharesField = Array.from(form.querySelectorAll('input, textarea, select'))
            .some(control => (control as any)[validationFieldKey] === modelAttr);
        if (!sharesField) {
            const errors = { ...state.errors.peek }; delete errors[modelAttr];
            const touched = { ...state.touched.peek }; delete touched[modelAttr];
            state.errors.value = errors; state.touched.value = touched;
            updateFormState(state);
        }
        el.removeEventListener('blur', blurListener);
        el.removeEventListener('input', inputListener);
        clearTimeout(timeout);
    });
}

/**
 * Process g-errors directive
 * Displays validation errors for a specific field or all fields
 * 
 * @example
 * <!-- Show errors for specific field -->
 * <span g-errors="email" class="error"></span>
 * 
 * <!-- Show all form errors -->
 * <div g-errors class="error-summary"></div>
 */
export function processErrorsDirective(el: HTMLElement): void {
    const fieldName = el.getAttribute('g-errors');
    el.removeAttribute('g-errors');

    // Find parent form
    const form = el.closest('form');
    if (!form) return;

    const state = getFormState(form);

    if (fieldName === '' || fieldName === null) {
        // Show all errors
        const dispose = effect(() => {
            const errors = state.errors.value;
			const errorEntries = Object.entries(errors).filter(([_, error]) => error !== null);
            Array.from(el.childNodes).forEach(child => disposeNode(child));
			el.replaceChildren(...errorEntries.map(([field, error]) => {
				const row = document.createElement('div');
				const label = document.createElement('strong');
				label.textContent = `${field}:`;
				row.append(label, document.createTextNode(` ${String(error)}`));
				return row;
			}));
			el.style.display = errorEntries.length ? '' : 'none';
        });

        if (!(el as any).__gyos_effects__) {
            (el as any).__gyos_effects__ = [];
        }
        (el as any).__gyos_effects__.push(dispose);
    } else {
        // Show specific field error (removed isTouched check as requested)
        const dispose = effect(() => {
            const errors = state.errors.value;
            const error = errors[fieldName];

            Array.from(el.childNodes).forEach(child => disposeNode(child));
            if (error) {
                el.textContent = error;
                el.style.display = '';
            } else {
                el.textContent = '';
                el.style.display = 'none';
            }
        });

        if (!(el as any).__gyos_effects__) {
            (el as any).__gyos_effects__ = [];
        }
        (el as any).__gyos_effects__.push(dispose);
    }
}

/**
 * The template walker visits each owned node, skipping pending and static trees.
 */
export function processFormValidation(root: HTMLElement, scope: any): void {
    // Process g-form first
    if (root instanceof HTMLFormElement && root.hasAttribute('g-form')) {
        processFormDirective(root, scope);
    }

    if (root.hasAttribute('g-validate')) processValidateDirective(root);
    if (root.hasAttribute('g-errors')) processErrorsDirective(root);
}
