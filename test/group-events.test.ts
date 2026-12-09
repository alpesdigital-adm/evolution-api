import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { WebhookController } from '@api/integrations/event/webhook/webhook.controller';
import { webhookSchema } from '@api/integrations/event/webhook/webhook.schema';
import { Events } from '@api/types/wa.types';
import { ConfigService, configService } from '@config/env.config';
import { instanceSchema } from '@validate/instance.schema';
import axios from 'axios';
import { Validator } from 'jsonschema';
import ts from 'typescript';

const url = 'https://webhook.exemplo.com';
const validator = new Validator();

test('os esquemas aceitam o pedido de entrada e os dois nomes da atualização', () => {
  const events = ['GROUP_JOIN_REQUEST', 'GROUPS_UPDATE', 'GROUP_UPDATE'];
  assert.equal(validator.validate({ webhook: { enabled: true, url, events } }, webhookSchema).valid, true);
  assert.equal(validator.validate({ instanceName: 'exemplo', webhookEvents: events }, instanceSchema).valid, true);
});

for (const events of [['GROUP_UPDATE'], ['GROUPS_UPDATE'], ['GROUP_UPDATE', 'GROUPS_UPDATE'], ['GROUP_UPSERT']]) {
  test(`groups.update respeita o filtro local ${events.join(', ')}`, async (t) => {
    t.mock.method(configService, 'get', (key: string) =>
      key === 'LOG' ? { LEVEL: [] } : { GLOBAL: { ENABLED: false, URL: '' } },
    );
    const webhook = new WebhookController(undefined, undefined);
    t.mock.method(webhook, 'get', async () => ({ enabled: true, url, webhookByEvents: true, events }));
    const post = t.mock.fn(async () => ({ status: 200 }));
    const create = t.mock.method(axios, 'create', () => ({ post }));
    const data = [{ id: '123456789@g.us', subject: 'Grupo fictício' }];

    await webhook.emit({
      instanceName: 'exemplo',
      origin: 'teste',
      event: 'groups.update',
      data,
      serverUrl: 'https://api.exemplo.com',
      dateTime: '2026-12-09T00:00:00.000Z',
      sender: '5511980000001@s.whatsapp.net',
      local: true,
    });

    if (events[0] === 'GROUP_UPSERT') {
      assert.equal(post.mock.callCount(), 0);
      return;
    }
    assert.equal(post.mock.callCount(), 1);
    assert.equal(create.mock.calls[0].arguments[0].baseURL, `${url}/groups-update`);
    assert.equal(post.mock.calls[0].arguments[1].event, 'groups.update');
    assert.deepEqual(post.mock.calls[0].arguments[1].data, data);
  });
}

test('o processador do Baileys encaminha as três ações e respeita groupsIgnore', async () => {
  // Executa o método real sem inicializar a sessão ou acessar serviços externos.
  const path = 'src/api/integrations/channel/whatsapp/whatsapp.baileys.service.ts';
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const service = source.statements.find(
    (node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === 'BaileysStartupService',
  )!;
  const handler = service.members.find((member) => member.name?.getText(source) === 'eventHandler')!;
  const compiled = ts.transpileModule(`return class { ${handler.getText(source)} }`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const Handler = new Function('Events', compiled)(Events);
  const instance = new Handler();
  const emitted: unknown[] = [];
  let groupsIgnore = false;
  let processEvent: (events: object) => void;
  instance.configService = { get: () => ({}) };
  instance.findSettings = async () => ({ groupsIgnore });
  instance.eventProcessingQueue = Promise.resolve();
  instance.sendDataWebhook = (event: string, data: unknown) => emitted.push({ event, data });
  instance.logger = { error: (error: unknown) => { throw error; } };
  instance.client = { ev: { process: (handler: typeof processEvent) => { processEvent = handler; } } };
  instance.eventHandler();

  const request = {
    id: '123456789@g.us',
    author: '12345@lid',
    authorPn: '5511980000001@s.whatsapp.net',
    participant: '67890@lid',
    participantPn: '5511980000002@s.whatsapp.net',
    method: 'invite_link',
  };
  const actions = ['created', 'revoked', 'rejected'];
  for (const action of actions) {
    processEvent({ 'group.join-request': { ...request, action, authorUsername: 'exemplo' } });
  }
  await instance.eventProcessingQueue;
  assert.deepEqual(emitted, actions.map((action) => ({ event: 'group.join-request', data: { ...request, action } })));

  groupsIgnore = true;
  processEvent({ 'group.join-request': { ...request, action: 'created' } });
  await instance.eventProcessingQueue;
  assert.equal(emitted.length, 3);
});

test('o webhook global usa as variáveis de atualização e pedido de entrada', async (t) => {
  const original = process.env;
  process.env = {
    ...original,
    WEBHOOK_EVENTS_GROUPS_UPDATE: 'true',
    WEBHOOK_EVENTS_GROUP_JOIN_REQUEST: 'true',
  };
  const flags = new ConfigService().get<{ EVENTS: Record<string, boolean> }>('WEBHOOK').EVENTS;
  process.env = original;

  t.mock.method(configService, 'get', (key: string) =>
    key === 'LOG' ? { LEVEL: [] } : { GLOBAL: { URL: url, ENABLED: true, WEBHOOK_BY_EVENTS: true }, EVENTS: flags },
  );
  const webhook = new WebhookController(undefined, undefined);
  t.mock.method(webhook, 'get', async () => null);
  const post = t.mock.fn(async () => ({ status: 200 }));
  const create = t.mock.method(axios, 'create', () => ({ post }));

  for (const event of ['groups.update', 'group.join-request']) {
    await webhook.emit({
      instanceName: 'exemplo',
      origin: 'teste',
      event,
      data: {},
      serverUrl: 'https://api.exemplo.com',
      dateTime: '2026-12-09T00:00:00.000Z',
      sender: '5511980000001@s.whatsapp.net',
    });
  }
  assert.equal(post.mock.callCount(), 2);
  assert.deepEqual(create.mock.calls.map(({ arguments: [config] }) => config.baseURL), [
    `${url}/groups-update`,
    `${url}/group-join-request`,
  ]);
});
