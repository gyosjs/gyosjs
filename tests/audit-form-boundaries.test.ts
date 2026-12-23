import { afterEach, describe, expect, it, vi } from 'vitest';
import Gyos from '../src/index';

let id = 0;
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function mount(fields: string, definition = {}) {
  const name = `FormAudit${++id}`;
  Gyos.scope(name, definition);
  document.body.innerHTML = `<main g-scope="${name}"><form g-form="form">${fields}</form></main>`;
  Gyos.mountAll();
  return Gyos.mountedScopes().get(document.querySelector('main')!);
}
afterEach(() => { Gyos.cleanup(); document.body.innerHTML = ''; vi.useRealTimers(); });

describe('form lifecycle audit', () => {
  it.each(['value', 'name', 'formaction', 'formmethod', 'formtarget', 'formenctype', 'fieldset', 'handler'])(
    'cancels a scheduled replay after a change to %s and permits a fresh submit', async attribute => {
      vi.useFakeTimers();
      const save = vi.fn();
      mount('<fieldset><button name="intent" value="save">Save</button></fieldset>', { save });
      const form = document.querySelector('form')!;
      const button = form.querySelector('button')!;
      const replay = vi.spyOn(form, 'requestSubmit').mockImplementation(() => {});
      const submit = () => form.dispatchEvent(new SubmitEvent('submit', { cancelable: true, submitter: button }));
      submit();
      await flush();
      if (attribute === 'fieldset') form.querySelector('fieldset')!.disabled = true;
      else if (attribute === 'handler') form.setAttribute('g-submit', 'save');
      else button.setAttribute(attribute, 'changed');
      await vi.advanceTimersByTimeAsync(0);
      expect(replay).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      form.querySelector('fieldset')!.disabled = false;
      submit();
      await vi.advanceTimersByTimeAsync(0);
      if (attribute === 'handler') expect(save).toHaveBeenCalledTimes(1);
      else expect(replay).toHaveBeenCalledExactlyOnceWith(button);
    }
  );

  it('does not call a different g-submit handler after an async validation', async () => {
    let release!: (valid: true) => void;
    const gate = new Promise<true>(resolve => { release = resolve; });
    Gyos.validator('auditIntent', () => gate);
    const save = vi.fn(), publish = vi.fn();
    mount('<input name="title" g-validate="auditIntent"><button>Save</button>', { save, publish });
    const form = document.querySelector('form')!;
    const button = form.querySelector('button')!;
    form.setAttribute('g-submit', 'save');
    const submit = () => form.dispatchEvent(new SubmitEvent('submit', { cancelable: true, submitter: button }));
    submit();
    form.setAttribute('g-submit', 'publish');
    release(true);
    await flush();
    expect(save).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    submit();
    await flush();
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it.each(['', 'email'])('disposes nested scopes replaced by g-errors="%s"', async field => {
    const source = Gyos.signal(0);
    const observed = vi.fn();
    const unmounted = vi.fn();
    Gyos.scope('FormErrorFallback', () => ({
      onMount() { this.$effect(() => observed(source())); },
      onUnmount: unmounted
    }));
    mount(`<div g-errors="${field}"><b g-scope="FormErrorFallback"></b></div>`);
    expect(unmounted).toHaveBeenCalledTimes(1);
    expect(Array.from(Gyos.mountedScopes().keys())).toEqual([document.querySelector('main')]);
    source(1);
    await flush();
    expect(observed.mock.calls).toEqual([[0]]);
  });

  it('checks a custom validator’s form context again when an unvalidated input changes', async () => {
    let release!: (valid: true) => void;
    const gate = new Promise<true>(resolve => { release = resolve; });
    Gyos.validator('auditContext', async (value, context) => {
      await gate;
      return value === context.form.source || 'mismatch';
    });
    const state = mount('<input name="source" value="one"><input name="copy" value="one" g-validate="auditContext">');
    const result = state.form.validateAll();
    document.querySelector('input')!.value = 'two';
    release(true);
    expect(await result).toBe(false);
    expect(state.form.errors().copy).toBe('mismatch');
  });

  it.each(['', 'different'])('rejects an edit to a previously validated field during submit (%s)', async value => {
    vi.useFakeTimers();
    let release!: (result: true) => void;
    const gate = new Promise<true>(resolve => { release = resolve; });
    const slow = vi.fn(() => gate);
    Gyos.validator('auditPeer', slow);
    const save = vi.fn();
    const state = mount(
      '<input name="password" value="original" g-validate="required"><input name="confirm" value="original" g-validate="same(password)"><input name="account" g-validate="auditPeer">',
      { save }
    );
    const form = document.querySelector('form')!;
    form.setAttribute('g-submit', 'save');
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    const input = form.querySelector('input')!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    if (value) await vi.advanceTimersByTimeAsync(400);
    release(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(save).not.toHaveBeenCalled();
    expect(state.form.errors()[value ? 'confirm' : 'password']).toBeTruthy();
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it('cancels replay when the original submitter is no longer owned by the form', async () => {
    vi.useFakeTimers();
    mount('<button>Save</button>');
    const form = document.querySelector('form')!;
    const submitter = form.querySelector('button')!;
    const replay = vi.spyOn(form, 'requestSubmit').mockImplementation(() => {});
    form.dispatchEvent(new SubmitEvent('submit', { cancelable: true, submitter }));
    await flush();
    submitter.remove();
    await vi.advanceTimersByTimeAsync(0);
    expect(replay).not.toHaveBeenCalled();
    form.dispatchEvent(new SubmitEvent('submit', { cancelable: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(replay).toHaveBeenCalledTimes(1);
  });

  it('flushes only this form’s pending models once before a valid custom submit', async () => {
    vi.useFakeTimers();
    const save = vi.fn();
    const state = mount(
      '<input name="email" g-model.debounce.500.trim="email" g-validate="required"><input type="checkbox" g-model.debounce.500="agreed"><input g-model.debounce.500="outside" form="other">',
      { email: 'old', agreed: false, outside: 'old', save() { save(state.email, state.agreed, state.outside); } }
    );
    const form = document.querySelector('form')!;
    form.setAttribute('g-submit', 'save');
    const [email, checkbox, outside] = Array.from(form.querySelectorAll('input'));
    email.value = '';
    checkbox.checked = true;
    outside.value = 'elsewhere';
    for (const field of [email, checkbox, outside]) field.dispatchEvent(new Event('input'));
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(save).not.toHaveBeenCalled();
    expect(state.email).toBe('old');
    email.value = '  new  ';
    email.dispatchEvent(new Event('input'));
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledWith('new', true, 'old');
    state.email = 'saved';
    await vi.advanceTimersByTimeAsync(500);
    expect(state.email).toBe('saved');
    expect(state.outside).toBe('elsewhere');
  });

  it('revalidates edits made while submission validation is awaiting a result', async () => {
    vi.useFakeTimers();
    const pending: Array<(value: true | string) => void> = [];
    Gyos.validator('auditEdited', () => new Promise<true | string>(resolve => pending.push(resolve)));
    const state = mount('<input name="email" value="old" g-validate="auditEdited">');
    let finished = false;
    const validation = state.form.validateAll().then((valid: boolean) => { finished = true; return valid; });
    const input = document.querySelector('input')!;
    input.value = 'new'; input.dispatchEvent(new Event('input'));
    pending[0](true); await flush();
    expect(finished).toBe(false);
    expect(pending).toHaveLength(2);
    pending[1]('new value is invalid'); expect(await validation).toBe(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(pending).toHaveLength(2);
  });

  it('ignores stale async errors and waits for the newest validation', async () => {
    const pending: Array<(value: true | string) => void> = [];
    Gyos.validator('auditAsync', () => new Promise<true | string>(resolve => pending.push(resolve)));
    const state = mount('<input name="email" g-validate="auditAsync">');
    const first = state.form.validateAll();
    const second = state.form.validateAll();
    pending[1](true); await second;
    pending[0]('old error'); await first;
    expect(state.form.errors().email).toBeNull();
    const third = state.form.validateAll(); const fourth = state.form.validateAll();
    let thirdFinished = false; void third.then(() => { thirdFinished = true; });
    pending[2](true); await flush(); expect(thirdFinished).toBe(false);
    pending[3]('current error'); expect(await fourth).toBe(false); expect(await third).toBe(false);
  });

  it('unregisters removed controls and ignores their pending responses', async () => {
    let resolve!: (value: string) => void;
    Gyos.validator('auditDisposed', () => new Promise<string>(done => { resolve = done; }));
    const state = mount('<input name="email" g-validate="auditDisposed">');
    const pending = state.form.validateAll();
    Gyos.cleanup(document.querySelector('input')!, true);
    resolve('late error'); await pending;
    expect(state.form.errors()).not.toHaveProperty('email');
    expect(await state.form.validateAll()).toBe(true);
  });

  it('validates a newly selected form branch before approving a pending submit', async () => {
    let resolve!: (value: true) => void;
    const submitted = vi.fn();
    Gyos.validator('auditFormBranch', () => new Promise<true>(done => { resolve = done; }));
    const state = mount(
      '<input *if="show" name="email" value="old" g-validate="auditFormBranch"><input *else name="phone" g-validate="required">',
      { show: true, submitForm: submitted }
    );
    const form = document.querySelector('form')!;
    form.setAttribute('g-submit', 'submitForm');
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

    state.show = false;
    await flush();
    resolve(true);
    await flush();
    await flush();

    expect(submitted).not.toHaveBeenCalled();
    expect(state.form.errors().phone).toBeTruthy();
    expect(state.form.touched().phone).toBe(true);

    form.querySelector('input')!.value = '123456';
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    expect(submitted).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('keeps the same *await control when validation touches it (pending=%s)', async pending => {
    const state = mount(
      '<section *await="request"><input *pending name="contact" g-validate="required"><input *then name="contact" g-validate="required"></section>',
      { request: pending ? new Promise(() => {}) : 'ready' }
    );
    const input = document.querySelector('input')!;
    input.dispatchEvent(new Event('blur'));
    await flush();
    expect(document.querySelector('input')).toBe(input);
    expect(state.form.touched().contact).toBe(true);
    expect(state.form.errors().contact).toBeTruthy();
  });

  it('rechecks a replacement branch without waiting for its removed validator', async () => {
    let release!: (error: string) => void;
    Gyos.validator('auditOldBranch', () => new Promise<string>(done => { release = done; }));
    const saved = vi.fn();
    const state = mount(
      '<input *if="email" name="contact" value="old" g-validate="auditOldBranch"><input *else name="contact" g-validate="required">',
      { email: true, save: saved }
    );
    const form = document.querySelector('form')!;
    form.setAttribute('g-submit', 'save');
    const submit = () => form.dispatchEvent(new Event('submit', { cancelable: true }));
    submit();
    state.email = false;
    await flush(); await flush();
    expect(saved).not.toHaveBeenCalled();
    expect(state.form.errors().contact).toBeTruthy();
    expect(state.form.touched().contact).toBe(true);

    form.querySelector('input')!.value = '123456';
    submit();
    await flush(); await flush();
    expect(saved).toHaveBeenCalledTimes(1);
    release('stale email error');
    await flush();
    expect(state.form.errors().contact).toBeNull();
    expect(saved).toHaveBeenCalledTimes(1);
  });

  it('keeps waiting for a live validator when another field unmounts', async () => {
    let finish!: (error: string) => void;
    Gyos.validator('auditGone', () => new Promise<true>(() => {}));
    const live = new Promise<string>(done => { finish = done; });
    Gyos.validator('auditLive', () => live);
    const state = mount(
      '<input *if="show" name="gone" g-validate="auditGone"><input name="live" g-validate="auditLive">',
      { show: true }
    );
    const result = vi.fn();
    const validation = state.form.validateAll().then(result);
    state.show = false;
    await flush();
    expect(result).not.toHaveBeenCalled();
    finish('invalid');
    await validation;
    expect(result).toHaveBeenCalledExactlyOnceWith(false);
    expect(state.form.errors().live).toBe('invalid');
  });

  it('does not report successful validation after the form is disposed', async () => {
    let resolve!: (value: true) => void;
    Gyos.validator('auditFormUnmount', () => new Promise<true>(done => { resolve = done; }));
    const state = mount('<input name="email" g-validate="auditFormUnmount">');
    const validateAll = state.form.validateAll;
    const pending = validateAll();

    Gyos.cleanup(document.querySelector('form')!, true);
    const settled = vi.fn();
    void pending.then(settled);
    await flush();
    expect(settled).toHaveBeenCalledExactlyOnceWith(false);
    resolve(true);

    expect(await pending).toBe(false);
    expect(await validateAll()).toBe(false);
  });

  it('registers and unregisters fields rendered by structural directives', async () => {
    const state = mount('<input *if="show" name="email" g-validate="required">', { show: true });
    expect(await state.form.validateAll()).toBe(false);
    state.show = false; await flush();
    expect(await state.form.validateAll()).toBe(true);
    state.show = true; await flush();
    expect(await state.form.validateAll()).toBe(false);
  });

  it('validates numeric zero, complete integers, and actual calendar dates', async () => {
    expect(await Gyos.validate(0, 'min(1)')).not.toBeNull();
    expect(await Gyos.validate('12abc', 'integer')).not.toBeNull();
    expect(await Gyos.validate('2025-02-30', 'date')).not.toBeNull();
    expect(await Gyos.validate('2024-02-29', 'date')).toBeNull();
  });
});
