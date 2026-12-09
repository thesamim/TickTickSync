// TickTickSync E2E Test Runner — all 12 use cases
// Usage: node testEndToEnd/e2e.mjs

import {
  log, readEnv, TickTickAPI, recordResult, printSummary, generateTestId,
  launchObsidian, waitForObsidianPage,
  buildDeployPlugin, writeDataJson,
  CDPSession
} from './lib.mjs';

let TT = new TickTickAPI();
let CDP = null;
let testTaskIds = [];
let inboxProjectId = '';

async function waitForDexie(cdp, testId, opts = {}) {
  const { timeout = 40000, expectDeleted = false } = opts;
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const dexie = await cdp.checkDexie(testId);
    if (expectDeleted) {
      if (dexie.found === 0) return { found: false, waited: Date.now() - start };
      if (dexie.found > 0 && dexie.testTasks[0]?.deleted === 1) return { task: dexie.testTasks[0], found: true, waited: Date.now() - start };
    } else if (dexie.found > 0) {
      return { task: dexie.testTasks[0], found: true, waited: Date.now() - start };
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  const dexie = await cdp.checkDexie(testId);
  return { found: dexie.found > 0, task: dexie.testTasks?.[0] || null, waited: Date.now() - start, dexie };
}

async function waitForTT(cdp, testId, timeout = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const check = await TT.getUpdatedTasks(0);
    if (check.ok && check.data?.syncTaskBean?.update?.some(t => t.title === testId)) {
      return { found: true, waited: Date.now() - start };
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  return { found: false, waited: Date.now() - start };
}

async function waitForTTDeleted(taskId, timeout = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const check = await TT.getUpdatedTasks(0);
    if (check.ok && check.data?.syncTaskBean?.update?.some(t => t.id === taskId && t.deleted === 1)) {
      return { found: true, waited: Date.now() - start };
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  return { found: false, waited: Date.now() - start };
}

async function ensurePluginReady(cdp) {
  const start = Date.now();
  while (Date.now() - start < 120000) {
    const r = await cdp.pluginCall('p.taskRepository.loadAllTasks()');
    if (r.ok && r.result && r.result !== 'null' && r.result !== '[]') {
      const dexie = await cdp.checkDexie('__nonexistent__');
      if (dexie.dbOk && dexie.meta?.lastFullSync) {
        log('[SETUP] Plugin ready, tasks=' + dexie.taskCount + ' lastFullSync=' + dexie.meta.lastFullSync);
        return true;
      }
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  log('[SETUP] Plugin may not have synced yet, but continuing');
  return true;
}

async function getSecondProjectId() {
  const r = await TT.getProjects();
  if (!r.ok || !r.data || r.data.length < 2) return null;
  for (const p of r.data) if (p.id !== inboxProjectId && p.id !== TT.inboxId) return p.id;
  return r.data[1]?.id || null;
}

async function cleanupAllTestTasks() {
  const r = await TT.getUpdatedTasks(0);
  if (r.ok && r.data?.syncTaskBean?.update) {
    const testTasks = r.data.syncTaskBean.update.filter(t => t.title && t.title.startsWith('E2E-'));
    for (const tt of testTasks) await TT.deleteTask(tt.id, tt.projectId);
    if (testTasks.length > 0) log('[CLEANUP] Removed ' + testTasks.length + ' stale tasks');
  }
  testTaskIds = [];
}

// ============================================================
async function test1a(cdp) {
  log('\n--- TEST 1a: Add TT task (default folder) ---');
  const { testId } = generateTestId('TTAddDef');
  const task = await TT.createTask(inboxProjectId, testId);
  if (!task) { recordResult('1a', false, 'createTask failed'); return; }
  testTaskIds.push({ id: task.id, projectId: task.projectId });

  await cdp.triggerSync(true);
  const r = await waitForDexie(cdp, testId);
  recordResult('1a. Add TT -> OBS (default folder)', r.found,
    r.found ? 'found in Dexie (' + (r.waited/1000).toFixed(1) + 's), file=' + (r.task?.file || '?') : JSON.stringify(r.dexie));
}

async function test1b(cdp) {
  log('\n--- TEST 1b: Add TT task (no default folder) ---');
  await cdp.pluginCall('p.settings.defaultProjectId="";p.saveSettings()');

  const { testId } = generateTestId('TTAddNoDef');
  const task = await TT.createTask(inboxProjectId, testId);
  if (!task) { recordResult('1b', false, 'createTask failed'); return; }
  testTaskIds.push({ id: task.id, projectId: task.projectId });

  await cdp.triggerSync(true);
  const r = await waitForDexie(cdp, testId);
  recordResult('1b. Add TT -> OBS (no default folder)', r.found,
    r.found ? 'found in Dexie (' + (r.waited/1000).toFixed(1) + 's)' : JSON.stringify(r.dexie));
}

async function test2(cdp) {
  log('\n--- TEST 2: Add task from OBS ---');
  const { testId } = generateTestId('OBSAdd');
  const oid = [...Array(24)].map(() => Math.floor(Math.random() * 16).toString(16)).join('');
  const modTime = new Date().toISOString().replace('Z', '+0000');
  const r = await cdp.pluginCall(
    'p.tickTickRestAPI.createTask({id:"' + oid + '",projectId:"' + inboxProjectId + '",title:"' + testId + '",content:"created from obsidian",desc:"",startDate:null,dueDate:null,timeZone:"America/Chicago",isAllDay:true,reminder:null,reminders:[],repeatFlag:null,priority:0,status:0,items:[],progress:0,modifiedTime:"' + modTime + '",deleted:0,assignee:null,isDirty:true,local:true,tags:[],childIds:[],parentId:null})'
  );
  if (r.ok && r.result?.id) testTaskIds.push({ id: r.result.id, projectId: inboxProjectId });
  const rr = await waitForTT(testId);
  if (rr.found) {
    const check = await TT.getUpdatedTasks(0);
    const foundT = check.data.syncTaskBean.update.find(t => t.title === testId);
    if (foundT && !testTaskIds.some(t => t.id === foundT.id)) testTaskIds.push({ id: foundT.id, projectId: foundT.projectId });
  }
  recordResult('2. Add task from OBS -> TT', rr.found,
    rr.found ? 'confirmed on TickTick (' + (rr.waited/1000).toFixed(1) + 's)' : 'not found: ' + JSON.stringify(r));
}

async function test3(cdp) {
  log('\n--- TEST 3: Update task in TT ---');
  const { testId } = generateTestId('TTUpd');
  const task = await TT.createTask(inboxProjectId, testId);
  if (!task) { recordResult('3', false, 'createTask failed'); return; }
  testTaskIds.push({ id: task.id, projectId: task.projectId });

  await cdp.triggerSync(true);
  let r = await waitForDexie(cdp, testId);
  if (!r.found) { recordResult('3', false, 'task not found after initial sync: ' + JSON.stringify(r.dexie)); return; }

  const newTitle = testId + '-UPD';
  const upRes = await TT.updateTask({ id: task.id, projectId: task.projectId, title: newTitle });
  if (!upRes) { recordResult('3', false, 'batch update failed'); return; }

  await cdp.triggerSync(true);
  const r2 = await waitForDexie(cdp, newTitle);
  recordResult('3. Update task in TT', r2.found,
    r2.found ? 'updated title in Dexie (' + (r2.waited/1000).toFixed(1) + 's)' : JSON.stringify(r2.dexie));
}

async function test4(cdp) {
  log('\n--- TEST 4: Update task in OBS ---');
  const { testId } = generateTestId('OBSUpd');
  const task = await TT.createTask(inboxProjectId, testId);
  if (!task) { recordResult('4', false, 'createTask failed'); return; }
  testTaskIds.push({ id: task.id, projectId: task.projectId });

  await cdp.triggerSync(true);
  let r = await waitForDexie(cdp, testId);
  if (!r.found) { recordResult('4', false, 'initial sync failed'); return; }

  const newTitle = testId + '-OBS';
  const modTime = new Date().toISOString().replace('Z', '+0000');
  const rr = await cdp.pluginCall(
    'p.tickTickRestAPI.updateTask({id:"' + task.id + '",projectId:"' + task.projectId + '",title:"' + newTitle + '",modifiedTime:"' + modTime + '"})'
  );

  const r2 = await waitForTT(newTitle);
  recordResult('4. Update task in OBS -> TT', r2.found,
    r2.found ? 'confirmed on TickTick (' + (r2.waited/1000).toFixed(1) + 's)' : JSON.stringify(rr));
}

async function test5(cdp) {
  log('\n--- TEST 5: Delete task in OBS ---');
  const { testId } = generateTestId('OBSDel');
  const task = await TT.createTask(inboxProjectId, testId);
  if (!task) { recordResult('5', false, 'createTask failed'); return; }
  testTaskIds.push({ id: task.id, projectId: task.projectId });

  await cdp.triggerSync(true);
  let r = await waitForDexie(cdp, testId);
  if (!r.found) { recordResult('5', false, 'initial sync failed'); return; }

  const rr = await cdp.pluginCall('p.tickTickRestAPI.deleteTask("' + task.id + '","' + task.projectId + '")');
  testTaskIds.pop();

  const r2 = await waitForTTDeleted(task.id);
  recordResult('5. Delete task in OBS -> TT', r2.found,
    r2.found ? 'confirmed deleted on TickTick (' + (r2.waited/1000).toFixed(1) + 's)' : JSON.stringify(rr));
}

async function test6(cdp) {
  log('\n--- TEST 6: Delete task in TT ---');
  const { testId } = generateTestId('TTDel');
  const task = await TT.createTask(inboxProjectId, testId);
  if (!task) { recordResult('6', false, 'createTask failed'); return; }
  testTaskIds.push({ id: task.id, projectId: task.projectId });

  await cdp.triggerSync(true);
  let r = await waitForDexie(cdp, testId);
  if (!r.found) { recordResult('6', false, 'initial sync failed'); return; }

  await TT.deleteTask(task.id, task.projectId);
  testTaskIds.pop();

  await cdp.triggerSync(true);
  const r2 = await waitForDexie(cdp, testId, { expectDeleted: true });
  const passed = !r2.found || (r2.task?.deleted === 1);
  recordResult('6. Delete task in TT', passed,
    passed ? (!r2.found ? 'removed from Dexie' : 'marked deleted in Dexie (' + (r2.waited/1000).toFixed(1) + 's)') : 'still active in Dexie');
}

async function test7(cdp) {
  log('\n--- TEST 7: Close task in TT ---');
  const { testId } = generateTestId('TTClose');
  const task = await TT.createTask(inboxProjectId, testId);
  if (!task) { recordResult('7', false, 'createTask failed'); return; }
  testTaskIds.push({ id: task.id, projectId: task.projectId });

  await cdp.triggerSync(true);
  let r = await waitForDexie(cdp, testId);
  if (!r.found) { recordResult('7', false, 'initial sync failed'); return; }

  await TT.closeTask(task.id, task.projectId);
  await cdp.triggerSync(true);

  const r2 = await waitForDexie(cdp, testId);
  const status = r2.task?.status;
  recordResult('7. Close task in TT', status === 2,
    status === 2 ? 'status=2 in Dexie (' + (r2.waited/1000).toFixed(1) + 's)' : 'expected 2 got ' + status);
}

async function test8(cdp) {
  log('\n--- TEST 8: Close task in OBS ---');
  const { testId } = generateTestId('OBSClose');
  const task = await TT.createTask(inboxProjectId, testId);
  if (!task) { recordResult('8', false, 'createTask failed'); return; }
  testTaskIds.push({ id: task.id, projectId: task.projectId });

  await cdp.triggerSync(true);
  let r = await waitForDexie(cdp, testId);
  if (!r.found) { recordResult('8', false, 'initial sync failed'); return; }

  const rr = await cdp.pluginCall('p.tickTickRestAPI.CloseTask("' + task.id + '","' + task.projectId + '")');

  const check = await TT.getUpdatedTasks(0);
  const found = check.ok && check.data?.syncTaskBean?.update?.some(t => t.id === task.id && t.status === 2);
  recordResult('8. Close task in OBS -> TT', found,
    found ? 'confirmed closed on TickTick' : JSON.stringify(rr));
}

async function test9(cdp) {
  log('\n--- TEST 9: Move task in TT ---');
  const project2 = await getSecondProjectId();
  if (!project2) { recordResult('9', false, 'need 2nd project'); return; }

  const { testId } = generateTestId('TTMove');
  const task = await TT.createTask(inboxProjectId, testId);
  if (!task) { recordResult('9', false, 'createTask failed'); return; }
  testTaskIds.push({ id: task.id, projectId: inboxProjectId });

  await cdp.triggerSync(true);
  let r = await waitForDexie(cdp, testId);
  if (!r.found) { recordResult('9', false, 'initial sync failed'); return; }

  const ok = await TT.moveTaskProject(task.id, inboxProjectId, project2);
  if (!ok) { recordResult('9', false, 'moveTaskProject API failed'); return; }
  testTaskIds[testTaskIds.length - 1].projectId = project2;

  await cdp.triggerSync(true);
  const r2 = await waitForDexie(cdp, testId);
  const newProj = r2.task?.projectId;
  recordResult('9. Move task in TT', newProj === project2,
    newProj === project2 ? 'projectId=' + newProj + ' (' + (r2.waited/1000).toFixed(1) + 's)' : 'expected ' + project2 + ' got ' + newProj);
}

async function test10(cdp) {
  log('\n--- TEST 10: Move task in OBS ---');
  const project2 = await getSecondProjectId();
  if (!project2) { recordResult('10', false, 'need 2nd project'); return; }

  const { testId } = generateTestId('OBSMove');
  const task = await TT.createTask(inboxProjectId, testId);
  if (!task) { recordResult('10', false, 'createTask failed'); return; }
  testTaskIds.push({ id: task.id, projectId: inboxProjectId });

  await cdp.triggerSync(true);
  let r = await waitForDexie(cdp, testId);
  if (!r.found) { recordResult('10', false, 'initial sync failed'); return; }

  await cdp.pluginCall('p.taskOperationsService.moveTaskToProject("' + task.id + '","' + project2 + '")');

  const r2 = await waitForDexie(cdp, testId);
  const newProj = r2.task?.projectId;
  const passed = newProj === project2;
  recordResult('10. Move task in OBS -> TT', passed,
    passed ? 'projectId=' + newProj + ' (' + (r2.waited/1000).toFixed(1) + 's)' : 'expected ' + project2 + ' got ' + newProj);
  if (passed) testTaskIds[testTaskIds.length - 1].projectId = project2;
}

async function test11(cdp) {
  log('\n--- TEST 11: Move child in TT ---');
  const uniq = Date.now();
  const parent1 = await TT.createTask(inboxProjectId, 'E2E-' + uniq + '-P1');
  if (!parent1) { recordResult('11', false, 'create parent1 failed'); return; }
  testTaskIds.push({ id: parent1.id, projectId: parent1.projectId });
  const parent2 = await TT.createTask(inboxProjectId, 'E2E-' + uniq + '-P2');
  if (!parent2) { recordResult('11', false, 'create parent2 failed'); return; }
  testTaskIds.push({ id: parent2.id, projectId: parent2.projectId });

  const { testId } = generateTestId('TTChild');
  const child = await TT.createTask(inboxProjectId, testId + '-CHILD', { parentId: parent1.id });
  if (!child) { recordResult('11', false, 'create child failed'); return; }
  testTaskIds.push({ id: child.id, projectId: child.projectId });

  await cdp.triggerSync(true);
  let r = await waitForDexie(cdp, testId + '-CHILD');
  if (!r.found) { recordResult('11', false, 'initial sync failed'); return; }

  const ok = await TT.moveTaskParent(child.id, parent2.id, inboxProjectId);
  if (!ok) { recordResult('11', false, 'moveTaskParent API failed'); return; }

  await cdp.triggerSync(true);
  const r2 = await waitForDexie(cdp, testId + '-CHILD');
  const newParent = r2.task?.parentId;
  recordResult('11. Move child in TT', newParent === parent2.id,
    newParent === parent2.id ? 'parentId=' + newParent + ' (' + (r2.waited/1000).toFixed(1) + 's)' : 'expected ' + parent2.id + ' got ' + newParent);
}

async function test12(cdp) {
  log('\n--- TEST 12: Move child in OBS ---');
  const uniq = Date.now();
  const parent = await TT.createTask(inboxProjectId, 'E2E-' + uniq + '-PAR');
  if (!parent) { recordResult('12', false, 'create parent failed'); return; }
  testTaskIds.push({ id: parent.id, projectId: parent.projectId });

  const { testId } = generateTestId('OBSChild');
  const child = await TT.createTask(inboxProjectId, testId + '-CHILD');
  if (!child) { recordResult('12', false, 'create child failed'); return; }
  testTaskIds.push({ id: child.id, projectId: child.projectId });

  await cdp.triggerSync(true);
  let r = await waitForDexie(cdp, testId + '-CHILD');
  if (!r.found) { recordResult('12', false, 'initial sync failed'); return; }

  await cdp.pluginCall(
    'p.taskOperationsService.moveTaskToParent("' + child.id + '","' + parent.id + '","' + inboxProjectId + '")'
  );

  const r2 = await waitForDexie(cdp, testId + '-CHILD');
  const newParent = r2.task?.parentId;
  recordResult('12. Move child in OBS -> TT', newParent === parent.id,
    newParent === parent.id ? 'parentId=' + newParent + ' (' + (r2.waited/1000).toFixed(1) + 's)' : 'expected ' + parent.id + ' got ' + newParent);
}

// ============================================================
async function main() {
  log('\n=== TickTickSync E2E — All 12 Use Cases === ' + new Date().toISOString() + '\n');
  const { user, pass } = readEnv();
  await TT.login(user, pass);
  const projRes = await TT.getProjects();
  if (!projRes.ok) throw new Error('Get projects failed');
  inboxProjectId = projRes.data[0].id;
  log('[INIT] Inbox: ' + inboxProjectId);
  await cleanupAllTestTasks();

  writeDataJson({
    baseURL: 'ticktick.com', automaticSynchronizationInterval: 9999,
    enableFullVaultSync: false, tagAndOr: 1, debugMode: true, logLevel: 'debug',
    SyncProject: '', SyncTag: '', defaultProjectId: TT.inboxId,
    defaultProjectName: 'Inbox', TickTickTasksFilePath: '/',
    keepProjectFolders: false, syncNotes: true, noteDelimiter: '---',
    fileLinksInTickTick: 'taskLink', taskLinksInObsidian: 'taskLink',
    bkupFolder: '/', inboxID: TT.inboxId, inboxName: 'Inbox', checkPoint: 0,
    skipBackup: true, vaultName: 'test-vault', deviceId: 'e2etest-device',
    deviceLabel: 'E2E-Test', token: TT.token, version: '1.1.17'
  });

  buildDeployPlugin();
  log('[INIT] Launching Obsidian...');
  await launchObsidian();
  const page = await waitForObsidianPage();
  log('[INIT] Page: ' + page.title);
  CDP = new CDPSession(page.webSocketDebuggerUrl);
  await CDP.connect();
  log('[INIT] Waiting for plugin...');
  await ensurePluginReady(CDP);

  await test1a(CDP);
  await test1b(CDP);
  await test2(CDP);
  await test3(CDP);
  await test4(CDP);
  await test5(CDP);
  await test6(CDP);
  await test7(CDP);
  await test8(CDP);
  await test9(CDP);
  await test10(CDP);
  await test11(CDP);
  await test12(CDP);

  log('\n[CLEANUP] Removing test tasks...');
  for (const t of testTaskIds) await TT.deleteTask(t.id, t.projectId);
  await cleanupAllTestTasks();

  const allPassed = printSummary();
  CDP.close();
  log('\nDone. ' + (allPassed ? 'ALL PASSED' : 'SOME FAILED'));
  process.exit(allPassed ? 0 : 1);
}

main().catch(err => {
  const msg = err?.message || String(err);
  log('FATAL: ' + msg);
  log(err?.stack || '');
  try { CDP?.close(); } catch {}
  process.exit(1);
});
