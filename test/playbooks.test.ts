import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_DEPLOY_PLAYBOOK, isDefaultPlaybook, loadPlaybooks, migrateLegacy, savePlaybooks, updateDeployPlaybook } from '../src/playbooks.js';

function tmpFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cap-pb-')), 'playbooks.json');
}

test('loadPlaybooks writes the default deploy playbook when the file is missing', () => {
  const file = tmpFile();
  const data = loadPlaybooks(file);
  assert.ok(fs.existsSync(file));
  assert.equal(data.version, 2);
  assert.equal(data.deploy.name, DEFAULT_DEPLOY_PLAYBOOK.name);
  assert.ok(data.deploy.prompt.includes('{{session_url}}'));
  assert.ok(isDefaultPlaybook(data.deploy));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 2);
});

test('legacy v1 list collapses to the "Resume cloud fix locally" entry and is rewritten as v2', () => {
  const file = tmpFile();
  const legacy = {
    version: 1,
    playbooks: [
      { id: 'a', name: 'Review remediation PR', prompt: 'review', createdAt: 't', updatedAt: 't' },
      { id: 'b', name: 'Resume cloud fix locally', prompt: 'my edited resume prompt', createdAt: 't', updatedAt: 't2' },
    ],
  };
  fs.writeFileSync(file, JSON.stringify(legacy));

  const data = loadPlaybooks(file);
  assert.equal(data.version, 2);
  assert.equal(data.deploy.name, 'Resume cloud fix locally');
  assert.equal(data.deploy.prompt, 'my edited resume prompt', 'user edits to the resume playbook survive');
  assert.equal(data.deploy.updatedAt, 't2');
  assert.ok(!isDefaultPlaybook(data.deploy));

  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(onDisk.version, 2);
  assert.equal(onDisk.deploy.name, 'Resume cloud fix locally');
  assert.equal('playbooks' in onDisk, false);
});

test('legacy v1 list without the resume entry keeps its first playbook; an empty list falls back to the default', () => {
  const first = migrateLegacy({ version: 1, playbooks: [{ id: 'a', name: 'A', prompt: 'pa' }, { id: 'b', name: 'B', prompt: 'pb' }] });
  assert.deepEqual([first.deploy.name, first.deploy.prompt], ['A', 'pa']);
  assert.equal(migrateLegacy({ version: 1, playbooks: [] }).deploy.name, DEFAULT_DEPLOY_PLAYBOOK.name);
  assert.equal(migrateLegacy({ version: 1, playbooks: [{ id: 'x', name: 'no prompt' }] }).deploy.name, DEFAULT_DEPLOY_PLAYBOOK.name);
});

test('updateDeployPlaybook round-trips through disk', () => {
  const file = tmpFile();
  let data = loadPlaybooks(file);
  data = updateDeployPlaybook(data, { prompt: 'changed {{title}}' });
  savePlaybooks(data, file);
  const reloaded = loadPlaybooks(file);
  assert.equal(reloaded.deploy.prompt, 'changed {{title}}');
  assert.equal(reloaded.deploy.name, DEFAULT_DEPLOY_PLAYBOOK.name);
  assert.ok(!isDefaultPlaybook(reloaded.deploy));

  savePlaybooks(updateDeployPlaybook(reloaded, DEFAULT_DEPLOY_PLAYBOOK), file);
  assert.ok(isDefaultPlaybook(loadPlaybooks(file).deploy), 'restoring the default is detectable');
});

test('corrupt playbooks file yields the default deploy playbook rather than crashing', () => {
  const file = tmpFile();
  fs.writeFileSync(file, '{oops');
  assert.equal(loadPlaybooks(file).deploy.name, DEFAULT_DEPLOY_PLAYBOOK.name);
});

test('a v2 file whose deploy entry is invalid falls back to the default', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ version: 2, deploy: { name: 'x' } }));
  assert.equal(loadPlaybooks(file).deploy.name, DEFAULT_DEPLOY_PLAYBOOK.name);
});
