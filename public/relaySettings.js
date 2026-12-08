// The "External access" dialog: points the app at a relay (android/scripts/relay.py — setup-relay-vm.sh
// provisions one in a Multipass VM in a single command) so the dashboard can be reached from outside the
// device. The app dials out and holds that one connection open; browsers connect to the relay, which
// pairs them with it. Only this dashboard is ever reachable through the relay — no other port on the
// device opens.
import { api } from './core.js';
import { el, footer, modal, toast } from './ui.js';

export function openRelaySettings() {
  const enabled = el('input', { type: 'checkbox', 'aria-label': 'Reach the dashboard through a relay' });
  const host = el('input', { type: 'text', placeholder: '10.0.4.32 or relay.example', autocomplete: 'off', spellcheck: false });
  const port = el('input', { type: 'number', min: 1, max: 65535, step: 1, value: 2222 });
  const token = el('input', { type: 'text', placeholder: 'the token printed by the relay setup', autocomplete: 'off', spellcheck: false });
  const error = el('p', { class: 'err', role: 'alert' });
  const status = el('p', { class: 'modal__text small' });

  const describe = (s) => {
    status.textContent =
      s.enabled && s.host
        ? `On: dialing ${s.host}:${s.port}. Browsers go to the relay's public port (8080 unless the setup script said otherwise).`
        : 'Off: the dashboard is only reachable from this device.';
  };

  const form = el(
    'form',
    {
      class: 'form',
      onsubmit: async (e) => {
        e.preventDefault();
        error.textContent = '';
        try {
          const { settings } = await api('PUT', '/api/settings/tunnel', {
            enabled: enabled.checked,
            host: host.value.trim(),
            port: Number(port.value),
            token: token.value.trim(),
          });
          toast('Relay settings saved', 'ok');
          describe(settings);
        } catch (err) {
          error.textContent = err.message;
        }
      },
    },
    el(
      'p',
      { class: 'modal__text small' },
      'The app keeps one outbound connection to a small relay open (android/scripts/relay.py — see android/scripts/setup-relay-vm.sh for a one-command setup in a Multipass VM), and browsers connect to that relay. Only this dashboard travels through it: nothing else on the device opens. The relay only has to be reachable from this device; it never has to reach back.',
    ),
    el('label', { class: 'row' }, el('span', { class: 'switch' }, enabled, el('span', { class: 'switch__track' })), el('strong', { text: 'Reach the dashboard through a relay' })),
    el('div', { class: 'two' }, el('label', { class: 'field' }, 'Relay host', host), el('label', { class: 'field' }, 'Relay port', port)),
    el('label', { class: 'field' }, 'Token', token),
    status,
    error,
    footer(el('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => m.close() }), el('button', { class: 'btn btn--primary', type: 'submit', text: 'Save settings' })),
  );

  const m = modal({ title: 'External access', wide: true });
  m.body.append(form);
  api('GET', '/api/settings/tunnel')
    .then(({ settings }) => {
      enabled.checked = settings.enabled;
      host.value = settings.host;
      port.value = settings.port;
      token.value = settings.token;
      describe(settings);
    })
    .catch(() => describe({ enabled: false, host: '' }));
}