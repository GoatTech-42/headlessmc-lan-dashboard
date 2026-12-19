'use strict';

function createInventoryWorkspace(send, refresh, preview) {
  const get = id => document.getElementById(id);
  const screenButton = get('inventory-screen');
  const mode = get('inventory-action');
  const groups = [
    { id: 'equipment-slots', slots: [5, 6, 7, 8, 45], width: 5 },
    { id: 'craft-slots', slots: [1, 2, 3, 4, 0], width: 5 },
    { id: 'storage-slots', slots: Array.from({ length: 27 }, (_, i) => i + 9), width: 9 },
    { id: 'hotbar-slots', slots: Array.from({ length: 9 }, (_, i) => i + 36), width: 9 },
  ];
  const labels = ['Crafting result', 'Crafting top left', 'Crafting top right', 'Crafting bottom left', 'Crafting bottom right',
    'Helmet', 'Chestplate', 'Leggings', 'Boots'];
  const labelFor = slot => labels[slot] ?? (slot === 45 ? 'Offhand' : slot >= 36 ? `Hotbar ${slot - 35}` : `Slot ${slot - 8}`);
  const buttons = new Map();
  let snapshot;
  let client;
  let busy = false;
  let dragging;
  let inspected;

  function canEdit() { return !preview && !busy && snapshot?.editable && snapshot.open; }

  async function operate(operation, slot = -1, target) {
    if (busy || preview || !snapshot?.editable || !client || (!snapshot.open && operation !== 'open')) return;
    const clientId = client.id;
    const revision = snapshot.revision;
    const status = get('inventory-status');
    status.textContent = '';
    busy = true;
    paint();
    try {
      const data = await send({ id: clientId, action: 'inventory', operation, revision, slot, target });
      if (client?.id === clientId) snapshot = data.inventory;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
      paint();
      void refresh();
    }
  }

  function activate(event, slot) {
    if (!canEdit()) return;
    const operation = event.shiftKey ? 'quick' : mode.value;
    if (operation === 'select' && (slot < 36 || slot > 44)) {
      get('inventory-status').textContent = 'Choose a slot in the hotbar.';
      return;
    }
    void operate(operation, slot);
  }

  function keydown(event, group, index) {
    if (/^[1-9]$/.test(event.key) && canEdit()) {
      event.preventDefault();
      void operate('select', 35 + Number(event.key));
      return;
    }
    if (event.key === 'Escape' && snapshot?.open) {
      event.preventDefault();
      void operate('close');
      return;
    }
    if (group.id === 'craft-slots') {
      const neighbors = [
        { ArrowRight: 1, ArrowDown: 2 }, { ArrowLeft: 0, ArrowRight: 4, ArrowDown: 3 },
        { ArrowUp: 0, ArrowRight: 3 }, { ArrowUp: 1, ArrowLeft: 2, ArrowRight: 4 }, { ArrowLeft: 1 },
      ];
      const next = neighbors[index][event.key];
      if (next !== undefined) {
        event.preventDefault();
        buttons.get(group.slots[next]).button.focus();
      }
      return;
    }
    const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -group.width, ArrowDown: group.width };
    const offset = offsets[event.key];
    if (offset === undefined) return;
    const next = group.slots[index + offset];
    if (next === undefined) return;
    event.preventDefault();
    buttons.get(next).button.focus();
  }

  for (const group of groups) {
    const parent = get(group.id);
    for (const [index, slot] of group.slots.entries()) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'inventory-slot';
      button.tabIndex = index === 0 ? 0 : -1;
      const shorthand = document.createElement('span');
      shorthand.className = 'inventory-mark';
      shorthand.setAttribute('aria-hidden', 'true');
      const count = document.createElement('span');
      count.className = 'inventory-count';
      count.setAttribute('aria-hidden', 'true');
      const anchor = document.createElement('span');
      anchor.className = 'inventory-slot-label';
      anchor.setAttribute('aria-hidden', 'true');
      anchor.textContent = slot >= 36 && slot <= 44 ? String(slot - 35) :
        ({ 0: 'Result', 5: 'Head', 6: 'Chest', 7: 'Legs', 8: 'Feet', 45: 'Offhand' })[slot] ?? '';
      button.append(shorthand, count, anchor);
      buttons.set(slot, { button, shorthand, count });
      button.addEventListener('focus', () => {
        for (const member of group.slots) buttons.get(member).button.tabIndex = member === slot ? 0 : -1;
        inspected = slot;
        paintInspection();
      });
      button.addEventListener('keydown', event => keydown(event, group, index));
      button.addEventListener('click', event => activate(event, slot));
      button.addEventListener('contextmenu', event => {
        if (!canEdit()) return;
        event.preventDefault();
        void operate('split', slot);
      });
      button.addEventListener('dragstart', event => {
        if (!canEdit() || snapshot.cursor || !snapshot.slots[slot]) {
          event.preventDefault();
          return;
        }
        dragging = slot;
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', labelFor(slot));
      });
      button.addEventListener('dragend', () => { dragging = undefined; });
      button.addEventListener('dragover', event => {
        if (canEdit() && dragging !== undefined && dragging !== slot && slot !== 0) event.preventDefault();
      });
      button.addEventListener('drop', event => {
        if (!canEdit() || dragging === undefined || dragging === slot || slot === 0) return;
        event.preventDefault();
        const source = dragging;
        dragging = undefined;
        void operate('drag', source, slot);
      });
      parent.append(button);
    }
  }

  screenButton.addEventListener('click', () => void operate(snapshot?.open ? 'close' : 'open'));

  function paintInspection() {
    const detail = get('inventory-inspect');
    detail.hidden = inspected === undefined || !snapshot;
    const stack = snapshot?.slots?.[inspected];
    if (!detail.hidden) detail.textContent = stack ? `${labelFor(inspected)} · ${stack.name} ×${stack.count}` : `${labelFor(inspected)} · Empty`;
  }

  function paint() {
    const open = Boolean(snapshot?.open);
    const cursor = snapshot?.cursor;
    const cursorLabel = cursor ? `Cursor: ${cursor.name} ×${cursor.count}` : 'Cursor empty';
    if (get('inventory-cursor').textContent !== cursorLabel) get('inventory-cursor').textContent = cursorLabel;
    screenButton.disabled = preview || busy || !snapshot?.editable;
    screenButton.textContent = busy ? 'Waiting for Minecraft…' : open ? 'Close inventory' : 'Open inventory';
    mode.disabled = !canEdit();
    get('inventory-board').setAttribute('aria-busy', String(busy));
    get('inventory-hint').textContent = preview ? 'Preview inventory.'
      : !client ? 'Add a client to get started.'
        : !snapshot ? 'Start the client and join a world to see its inventory.'
          : cursor ? 'Choose a slot to put down the item on your cursor.'
            : open ? 'Gameplay controls are paused. Click or drag to move items. Shift-click quick moves. Keys 1–9 select the hotbar.'
              : snapshot.editable ? 'Open the Minecraft inventory to move items.'
                : 'Return to the world in Survival or Adventure mode to edit.';
    for (const [slot, { button, shorthand, count }] of buttons) {
      const stack = snapshot?.slots?.[slot];
      const selected = slot === 36 + snapshot?.selected;
      const description = `${labelFor(slot)}: ${stack ? `${stack.name}, ${stack.count}` : 'empty'}${selected ? ', selected' : ''}`;
      button.title = description;
      button.setAttribute('aria-label', description);
      button.setAttribute('aria-disabled', String(!canEdit()));
      button.classList.toggle('selected', selected);
      button.classList.toggle('filled', Boolean(stack));
      button.draggable = Boolean(canEdit() && stack && !cursor);
      shorthand.textContent = stack ? stack.name.split(/\s+/).at(-1) : '';
      count.textContent = stack && stack.count > 1 ? String(stack.count) : '';
    }
    paintInspection();
  }

  return {
    update(next, inventory) {
      if (client?.id !== next?.id) {
        snapshot = undefined;
        inspected = undefined;
        get('inventory-status').textContent = '';
      }
      client = next;
      get('inventory-client').textContent = client?.name ?? 'Select a Minecraft client.';
      if (!inventory || !snapshot || inventory.revision >= snapshot.revision) snapshot = inventory;
      paint();
    },
  };
}
