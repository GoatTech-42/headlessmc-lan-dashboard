'use strict';

const clientController = (() => {
  const controls = {
    forward: { label: 'Forward', icon: '↑', shortcut: 'W' },
    left: { label: 'Left', icon: '←', shortcut: 'A' },
    back: { label: 'Back', icon: '↓', shortcut: 'S' },
    right: { label: 'Right', icon: '→', shortcut: 'D' },
    jump: { label: 'Jump', shortcut: 'Space' },
    attack: { label: 'Attack', shortcut: 'J', switchable: true },
    use: { label: 'Use', shortcut: 'K', switchable: true },
    sneak: { label: 'Sneak', shortcut: 'C' },
  };
  const shortcuts = {
    KeyW: 'forward', ArrowUp: 'forward', KeyA: 'left', ArrowLeft: 'left',
    KeyS: 'back', ArrowDown: 'back', KeyD: 'right', ArrowRight: 'right',
    Space: 'jump', KeyJ: 'attack', KeyK: 'use', KeyC: 'sneak',
  };
  let active;
  let requests = Promise.resolve();
  let pendingInput = 0;
  const scriptEditors = new WeakMap();

  const isTap = (session, control) => controls[control].switchable && session.mode === 'tap';

  function node(tag, className, label) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (label) element.textContent = label;
    return element;
  }

  function send(session, action, control, silent = false, sequence, durationMs) {
    if (session.preview) return;
    const isInput = ['tap', 'press', 'connect'].includes(action);
    const revision = session.modeRevision;
    const report = message => {
      if ((session.embedded || active === session) && !silent) session.feedback.textContent = message;
    };
    if (isInput && (pendingInput >= 8 || (session.sequence && sequence !== session.sequence))) {
      report('The controller is busy. Wait a moment and press again.');
      return;
    }
    if (isInput) pendingInput++;
    requests = requests.then(async () => {
      // Queued taps and presses from a dismissed panel must never reach a client.
      if (!session.embedded && session !== active && isInput) return false;
      if (sequence?.signal.aborted && isInput) return false;
      if (!sequence && isInput && controls[control]?.switchable && revision !== session.modeRevision) return false;
      try {
        const response = await fetch('/api/client-input', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: session.id, action, control, durationMs }),
          keepalive: ['release', 'release-all'].includes(action),
          signal: AbortSignal.timeout(2500),
        });
        if (!response.ok) {
          const payload = await response.json().catch(() => ({}));
          report(response.status === 401
            ? 'Your dashboard session ended. Sign in again to use the controller.'
            : payload.error || 'The client could not receive that input.');
        } else if (!silent) {
          report(action === 'connect' ? 'Connection requested. Check the server console for join status.' : '');
        }
        return response.ok;
      } catch {
        report('Controller connection interrupted. Release the controls and try again.');
        return false;
      }
    }).finally(() => {
      if (isInput) pendingInput--;
    });
    return requests;
  }

  function paintHeld(session, control, pressed) {
    const button = session.buttons.get(control);
    button.classList.toggle('is-held', pressed);
    button.setAttribute('aria-pressed', String(pressed));
  }

  function press(session, control, source) {
    if (session.preview || session.sequence || !session.buttons.has(control) || session.sources.has(source)) return;
    session.sources.set(source, control);
    if (session.holds.has(control)) return;
    send(session, 'press', control);
    paintHeld(session, control, true);
    const timer = setTimeout(() => {
      if (active !== session || !session.holds.get(control)) return;
      session.holds.set(control, null);
      paintHeld(session, control, false);
      send(session, 'release', control, true);
      session.feedback.textContent = 'Hold ended. Release the button before holding it again.';
    }, 5000);
    session.holds.set(control, timer);
  }

  function releaseSource(session, source) {
    const control = session.sources.get(source);
    if (!control) return;
    session.sources.delete(source);
    if ([...session.sources.values()].includes(control)) return;
    clearTimeout(session.holds.get(control));
    session.holds.delete(control);
    paintHeld(session, control, false);
    send(session, 'release', control, true);
  }

  function releaseAll(session) {
    session.sequence?.abort();
    if (!session.holds.size && !session.sources.size) return;
    for (const [control, timer] of session.holds) {
      clearTimeout(timer);
      paintHeld(session, control, false);
    }
    session.holds.clear();
    session.sources.clear();
    send(session, 'release-all', undefined, true);
  }

  function sequenceEditor(session) {
    const panel = node('details', 'sequence-panel');
    panel.append(node('summary', '', session.embedded ? 'Sequence blocks' : 'Script mode'));
    panel.open = Boolean(session.embedded);
    const rows = node('ol', 'sequence-rows');
    const toolbar = node('div', 'actions');
    const status = node('p', 'controller-note', 'Blocks run once in order. Durations are in ms. Block toggles last up to five seconds.');
    status.setAttribute('role', 'status');
    const add = node('button', 'quiet', 'Add block');
    const run = node('button', 'primary', 'Run once');
    const stop = node('button', 'quiet', 'Stop');
    for (const button of [add, run, stop]) button.type = 'button';
    stop.disabled = true;
    toolbar.append(add, run, stop);
    panel.append(rows, toolbar, status);
    const available = [...session.buttons.keys()];
    const tapControls = available.filter(control => controls[control].switchable);
    const blockTypes = [['wait', 'Wait'], ['hold', 'Hold'], ['toggle', 'Toggle']];
    if (tapControls.length) blockTypes.unshift(['tap', 'Use once']);
    const draftKey = session.embedded && !session.preview ? `hmc.sequence.${session.id}` : null;

    function saveDraft() {
      if (!draftKey) return;
      try {
        localStorage.setItem(draftKey, JSON.stringify([...rows.children].map(row => row.readBlock())));
      } catch { /* Storage is optional. */ }
    }

    function setControlsRunning(running) {
      for (const field of rows.querySelectorAll('button, input, select')) field.disabled = running;
      if (!running) for (const row of rows.children) row.refreshFields();
      add.disabled = running || rows.children.length >= 16;
      run.disabled = running || session.preview || session.ready === false || !rows.children.length;
      stop.disabled = !running;
    }

    function addBlock(focus = true, draft) {
      if (rows.children.length >= 16) return;
      const row = node('li', 'sequence-block');
      const kind = node('select');
      kind.setAttribute('aria-label', 'Block action');
      for (const [value, label] of blockTypes) kind.add(new Option(label, value));
      const control = node('select');
      control.setAttribute('aria-label', 'Block control');
      const duration = node('input');
      Object.assign(duration, { type: 'number', min: '100', max: '5000', step: '100', value: '500' });
      duration.setAttribute('aria-label', 'Block duration in milliseconds');
      const remove = node('button', 'quiet', 'Remove');
      remove.type = 'button';
      row.refreshFields = () => {
        const previous = control.value;
        const choices = kind.value === 'tap' ? tapControls : available;
        control.replaceChildren(...choices.map(key => new Option(controls[key].label, key)));
        if (choices.includes(previous)) control.value = previous;
        control.disabled = kind.value === 'wait';
        duration.disabled = kind.value === 'tap' || kind.value === 'toggle';
      };
      row.readBlock = () => ({ kind: kind.value, control: control.value, duration: duration.valueAsNumber, valid: duration.disabled || duration.checkValidity() && duration.value !== '' });
      kind.addEventListener('change', row.refreshFields);
      remove.addEventListener('click', () => { row.remove(); setControlsRunning(false); saveDraft(); add.focus(); });
      row.append(kind, control, duration, remove);
      rows.append(row);
      if (draft && blockTypes.some(([value]) => value === draft.kind)) kind.value = draft.kind;
      row.refreshFields();
      if ([...control.options].some(option => option.value === draft?.control)) control.value = draft.control;
      if (Number.isInteger(draft?.duration) && draft.duration >= 100 && draft.duration <= 5000) duration.value = draft.duration;
      setControlsRunning(false);
      if (focus) kind.focus();
    }

    const pause = (ms, signal) => new Promise(resolve => {
      function finish() { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); }
      const timer = setTimeout(finish, ms);
      if (signal.aborted) finish();
      else signal.addEventListener('abort', finish, { once: true });
    });

    rows.addEventListener('change', saveDraft);
    rows.addEventListener('input', saveDraft);
    add.addEventListener('click', () => { addBlock(); saveDraft(); });
    stop.addEventListener('click', () => session.sequence?.abort());
    panel.addEventListener('toggle', () => { if (!panel.open) session.sequence?.abort(); });
    run.addEventListener('click', async () => {
      if (session.sequence || session.preview) return;
      if (session.presetActive) {
        status.textContent = 'Turn off Hold Attack + Use before running blocks.';
        return;
      }
      const blocks = [...rows.children].map(row => row.readBlock());
      if (blocks.some(block => !block.valid)) {
        status.textContent = 'Enter a duration from 100 to 5000 ms in 100 ms steps.';
        return;
      }
      releaseAll(session);
      const execution = new AbortController();
      session.sequence = execution;
      const toggled = new Map();
      setControlsRunning(true);
      stop.focus();
      let outcome = 'Sequence complete.';
      try {
        for (const [index, block] of blocks.entries()) {
          if (execution.signal.aborted) break;
          status.textContent = `Running block ${index + 1} of ${blocks.length}…`;
          if (block.kind === 'wait') {
            await pause(block.duration, execution.signal);
            continue;
          }
          const { control, kind, duration } = block;
          const held = (toggled.get(control) ?? 0) > performance.now();
          if (held && kind !== 'toggle') {
            outcome = `Block ${index + 1} needs ${controls[control].label} released first.`;
            break;
          }
          const action = kind === 'tap' ? 'tap' : held ? 'release' : 'press';
          if (!await send(session, action, control, true, execution, kind === 'hold' ? duration : undefined)) {
            outcome = `Block ${index + 1} could not run. Check the client connection and try again.`;
            break;
          }
          if (kind === 'toggle') toggled.set(control, held ? 0 : performance.now() + 5000);
          if (kind === 'hold') {
            await pause(duration, execution.signal);
            await send(session, 'release', control, true);
          }
          await pause(140, execution.signal);
        }
      } finally {
        await send(session, 'release-all', undefined, true);
        session.sequence = undefined;
        status.textContent = execution.signal.aborted ? 'Sequence stopped.' : outcome;
        setControlsRunning(false);
        if (document.activeElement === stop) run.focus();
      }
    });
    let draft = null;
    if (draftKey) {
      try { draft = JSON.parse(localStorage.getItem(draftKey)); } catch { /* Use the starter block. */ }
    }
    if (Array.isArray(draft)) {
      for (const block of draft.slice(0, 16)) addBlock(false, block);
      setControlsRunning(false);
    } else addBlock(false);
    session.updateEditor = () => setControlsRunning(Boolean(session.sequence));
    return panel;
  }

  function renderScriptEditor(container, client, { preview = false, visible = true } = {}) {
    const current = scriptEditors.get(container);
    if (!visible) { current?.sequence?.abort(); return; }
    const offered = preview ? Object.keys(controls) : (client?.controller?.controls ?? []).filter(key => Object.hasOwn(controls, key));
    if (!client || !offered.length) {
      current?.sequence?.abort();
      scriptEditors.delete(container);
      if (!container.firstChild || current) container.replaceChildren(node('p', 'muted', 'Select a client with controller bindings.'));
      return;
    }
    const key = JSON.stringify([client.id, offered]);
    const ready = Boolean(client.controller?.ready);
    if (current?.key === key) {
      if (current.ready !== ready) {
        current.ready = ready;
        if (!ready) current.sequence?.abort();
        current.updateEditor();
      }
      current.presetActive = Boolean(client.controller?.holdActive);
      return;
    }
    current?.sequence?.abort();
    const feedback = node('p', 'controller-feedback');
    feedback.setAttribute('role', 'status');
    const session = { id: client.id, key, preview, ready, embedded: true, feedback, modeRevision: 0,
      buttons: new Map(offered.map(control => [control, null])), holds: new Map(), sources: new Map(),
      presetActive: Boolean(client.controller?.holdActive) };
    scriptEditors.set(container, session);
    container.replaceChildren(sequenceEditor(session), feedback);
  }

  function close() {
    if (!active) return;
    finish(active);
  }

  function finish(session) {
    if (active !== session) return;
    releaseAll(session);
    active = undefined;
    session.listeners.abort();
    session.dialog.close();
    session.dialog.remove();
    const opener = session.opener.isConnected
      ? session.opener
      : document.querySelector(`[data-controller-client="${CSS.escape(session.id)}"]`);
    if (opener && !opener.disabled) opener.focus();
  }

  function opener(client, { preview = false } = {}) {
    if (!preview && !client.controller?.enabled) return '';
    const button = node('button', '', 'Controller');
    button.type = 'button';
    button.dataset.controllerClient = client.id;
    button.setAttribute('aria-haspopup', 'dialog');
    button.disabled = !preview && !client.controller?.ready;
    if (button.disabled) button.title = 'Start the client and wait for its controller to connect.';
    return button.outerHTML;
  }

  function open(client, openerButton, { preview = false } = {}) {
    if (active || (!preview && !client.controller?.ready)) return;
    const offered = new Set(preview
      ? Object.keys(controls)
      : Array.isArray(client.controller?.controls) ? client.controller.controls : []);
    const dialog = node('dialog', 'client-controller');
    dialog.setAttribute('aria-labelledby', 'client-controller-title');
    dialog.setAttribute('aria-describedby', 'client-controller-note');
    const head = node('header', 'controller-head');
    const heading = node('div');
    const title = node('h2', '', 'Client controller');
    title.id = 'client-controller-title';
    title.tabIndex = -1;
    heading.append(title, node('p', 'muted', client.name));
    const dismiss = node('button', 'quiet', 'Close');
    dismiss.type = 'button';
    head.append(heading, dismiss);
    const body = node('div', 'controller-body');
    const connection = node('div', 'controller-mode');
    const connect = node('button', 'quiet', 'Connect / reconnect');
    connect.type = 'button';
    connect.disabled = preview;
    connect.title = 'Connect to the configured server. Reconnecting can interrupt the current session.';
    connect.setAttribute('aria-label', 'Connect or reconnect to the configured server');
    connection.append(node('span', 'muted', 'Server'), connect);
    const movement = node('div', 'controller-movement');
    movement.setAttribute('role', 'group');
    movement.setAttribute('aria-label', 'Movement');
    const actions = node('div', 'controller-actions');
    actions.setAttribute('role', 'group');
    actions.setAttribute('aria-label', 'Actions');
    const note = node('p', 'controller-note', preview
      ? 'Preview only. Start an enabled headless client to use these controls.'
      : 'Holds last up to five seconds. Release and press again to continue.');
    note.id = 'client-controller-note';
    const feedback = node('p', 'controller-feedback');
    feedback.setAttribute('role', 'status');
    body.append(connection, movement, actions, note, feedback);
    dialog.append(head, body);
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    connect.addEventListener('click', () => send(session, 'connect'), options);
    const session = {
      dialog, listeners, id: client.id, preview, feedback, opener: openerButton,
      sources: new Map(), holds: new Map(), buttons: new Map(), mode: 'tap', modeRevision: 0,
    };
    for (const [control, definition] of Object.entries(controls)) {
      if (!offered.has(control)) continue;
      const button = node('button', 'controller-key');
      button.type = 'button';
      button.dataset.control = control;
      button.disabled = preview;
      button.setAttribute('aria-label', definition.label);
      button.setAttribute('aria-keyshortcuts', { forward: 'W ArrowUp', back: 'S ArrowDown', left: 'A ArrowLeft', right: 'D ArrowRight', jump: 'Space', attack: 'J', use: 'K', sneak: 'C' }[control]);
      if (definition.icon) {
        const icon = node('span', 'controller-arrow', definition.icon);
        icon.setAttribute('aria-hidden', 'true');
        button.append(icon);
      }
      const label = node('span', 'controller-label', definition.label);
      button.append(label, node('kbd', 'controller-shortcut', definition.shortcut));
      session.buttons.set(control, button);
      if (!definition.switchable) button.setAttribute('aria-pressed', 'false');
      button.addEventListener('pointerdown', event => {
        if (event.button !== 0 || session.preview || isTap(session, control)) return;
        event.preventDefault();
        button.focus({ preventScroll: true });
        press(session, control, `pointer:${event.pointerId}`);
        if (typeof button.setPointerCapture === 'function') button.setPointerCapture(event.pointerId);
      }, options);
      button.addEventListener('lostpointercapture', event => releaseSource(session, `pointer:${event.pointerId}`), options);
      button.addEventListener('click', event => {
        if (isTap(session, control)) {
          send(session, 'tap', control);
        } else if (event.detail === 0 && !session.preview) {
          // Assistive activation without a physical key or pointer gets a brief press.
          const source = `activation:${control}`;
          press(session, control, source);
          setTimeout(() => { if (active === session) releaseSource(session, source); }, 120);
        }
      }, options);
      (definition.icon ? movement : actions).append(button);
    }
    if (session.buttons.size) note.before(sequenceEditor(session));
    if (offered.has('attack') || offered.has('use')) {
      const modeGroup = node('div', 'controller-mode');
      modeGroup.setAttribute('role', 'group');
      modeGroup.setAttribute('aria-label', 'Attack and use input mode');
      modeGroup.append(node('span', 'muted', 'Attack and use'));
      const buttons = ['tap', 'hold'].map(mode => {
        const button = node('button', 'quiet', mode === 'tap' ? 'Tap' : 'Hold');
        button.type = 'button';
        button.dataset.actionMode = mode;
        button.disabled = preview;
        return button;
      });
      function setMode(mode) {
        if (session.mode !== mode) {
          for (const [source, control] of session.sources) if (controls[control].switchable) releaseSource(session, source);
          session.modeRevision++;
          session.mode = mode;
        }
        for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.actionMode === mode));
        for (const control of ['attack', 'use']) {
          const button = session.buttons.get(control);
          if (!button) continue;
          const label = controls[control].label + (mode === 'tap' ? ' once' : '');
          button.querySelector('.controller-label').textContent = label;
          button.setAttribute('aria-label', label);
          if (mode === 'hold') button.setAttribute('aria-pressed', 'false');
          else button.removeAttribute('aria-pressed');
        }
      }
      for (const button of buttons) button.addEventListener('click', () => setMode(button.dataset.actionMode), options);
      modeGroup.append(...buttons);
      actions.before(modeGroup);
      setMode(session.mode);
    }
    dismiss.addEventListener('click', close, options);
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      close();
    }, options);
    dialog.addEventListener('close', () => finish(session), options);
    dialog.addEventListener('keydown', event => {
      if (session.sequence || event.target.matches('input, select, textarea, summary')) return;
      if (event.repeat && (event.code === 'Enter' || event.code === 'Space') && event.target.classList.contains('controller-key')) {
        event.preventDefault();
        return;
      }
      const focusedControl = event.target.dataset.control;
      if (!preview && !event.ctrlKey && !event.metaKey && !event.altKey && focusedControl && !isTap(session, focusedControl)
        && (event.code === 'Enter' || event.code === 'Space')) {
        event.preventDefault();
        press(session, focusedControl, `key:${event.code}`);
        return;
      }
      const control = shortcuts[event.code];
      if (preview || event.ctrlKey || event.metaKey || event.altKey || !session.buttons.has(control)) return;
      if (event.code === 'Space' && event.target instanceof HTMLButtonElement) return;
      event.preventDefault();
      if (event.repeat) return;
      if (isTap(session, control)) send(session, 'tap', control);
      else press(session, control, `key:${event.code}`);
    }, options);
    dialog.addEventListener('keyup', event => {
      const source = `key:${event.code}`;
      if (session.sources.has(source)) {
        event.preventDefault();
        releaseSource(session, source);
      }
    }, options);
    for (const type of ['pointerup', 'pointercancel']) {
      window.addEventListener(type, event => releaseSource(session, `pointer:${event.pointerId}`), { ...options, capture: true });
    }
    window.addEventListener('blur', () => releaseAll(session), options);
    window.addEventListener('pagehide', () => releaseAll(session), options);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) releaseAll(session);
    }, options);
    active = session;
    document.body.append(dialog);
    dialog.showModal();
    title.focus({ preventScroll: true });
  }

  function sync(clients) {
    if (!active || active.preview) return;
    const state = clients.find(client => client.id === active.id)?.controller;
    const offered = new Set(Array.isArray(state?.controls) ? state.controls : []);
    if (!state?.ready || [...active.buttons.keys()].some(control => !offered.has(control))) close();
  }

  return { opener, open, sync, close, renderScriptEditor };
})();
