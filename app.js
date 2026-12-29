// 小轩 AI 管家原型：数据仅保存在当前浏览器，不会上传到服务器。

const $ = (id) => document.getElementById(id);
const STORAGE_KEYS = ["xx_todos", "xx_notes", "xx_orders"];
const BACKUP_FORMAT = "xiaoxuan-ai-studio-backup";
const BACKUP_VERSION = 1;
const SNAPSHOT_PREFIX = "xx_recovery_snapshot_v1_";
const LEGACY_SNAPSHOT_KEYS = ["xx_pre_import_backup_v1","xx_pre_clear_backup_v1","xx_pre_restore_rollback_v1","xx_pre_emergency_restore_rollback_v1"];
const STORAGE_LOCK_NAME = "xiaoxuan-ai-studio-data-write-v1";
let storageIssues = [];
let recoveryRequired = false;
let backupExportedThisSession = false;
let lastKnownRawSnapshot = null;
let staleTabDetected = false;

// 读取时只检查，不修剪或覆盖损坏数据。任何异常都会锁定普通写入。
function readList(key, isValid) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return [];
    const value = JSON.parse(raw);
    if (!Array.isArray(value) || !value.every(isValid) ||
        new Set(value.map((item) => item.id)).size !== value.length) {
      throw new Error("本地数据结构不兼容或存在重复 ID");
    }
    return value;
  } catch {
    storageIssues.push(key);
    recoveryRequired = true;
    return [];
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value, allowed, required) {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  return keys.every((key) => allowed.includes(key)) &&
    required.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function sameJsonValue(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameJsonValue(value, right[index]));
  }
  if (isObject(left) || isObject(right)) {
    if (!isObject(left) || !isObject(right)) return false;
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    return leftKeys.length === rightKeys.length &&
      leftKeys.every((key, index) =>
        key === rightKeys[index] && sameJsonValue(left[key], right[key]));
  }
  return false;
}

function validTodo(item) {
  return hasOnlyKeys(item, ["id", "text", "done"], ["id", "text", "done"]) &&
    typeof item.id === "string" && item.id.length > 0 &&
    typeof item.text === "string" && typeof item.done === "boolean";
}

function validNote(item) {
  return hasOnlyKeys(item, ["id", "text"], ["id", "text"]) &&
    typeof item.id === "string" && item.id.length > 0 &&
    typeof item.text === "string";
}

function validOrder(item) {
  return hasOnlyKeys(item, ["id", "name", "spec", "qty", "remark"], ["id", "name", "qty"]) &&
    typeof item.id === "string" && item.id.length > 0 &&
    typeof item.name === "string" &&
    (item.spec === undefined || typeof item.spec === "string") &&
    Number.isInteger(item.qty) && item.qty >= 1 && item.qty <= 99 &&
    (item.remark === undefined || typeof item.remark === "string");
}

function readRawSnapshot() {
  return Object.fromEntries(STORAGE_KEYS.map((key) => [key, localStorage.getItem(key)]));
}

function makeBackup() {
  if (lastKnownRawSnapshot && !sameRawSnapshot(readRawSnapshot(),lastKnownRawSnapshot)) {
    markTabStale();
    throw new Error("其他标签页已修改数据，请刷新后再导出。");
  }
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    data: { todos, notes, orders },
    // 原始字符串用于保留启动时发现的损坏内容，便于人工恢复。
    rawStorage: readRawSnapshot()
  };
}

function validateBackup(value) {
  if (!hasOnlyKeys(value, ["format", "version", "exportedAt", "data", "rawStorage"],
      ["format", "version", "exportedAt", "data", "rawStorage"])) {
    throw new Error("备份文件结构不完整。");
  }
  if (value.format !== BACKUP_FORMAT || value.version !== BACKUP_VERSION) {
    throw new Error("备份文件版本不受支持。");
  }
  if (typeof value.exportedAt !== "string" || Number.isNaN(Date.parse(value.exportedAt))) {
    throw new Error("备份时间格式无效。");
  }
  if (!hasOnlyKeys(value.data, ["todos", "notes", "orders"], ["todos", "notes", "orders"]) ||
      !Array.isArray(value.data.todos) || !value.data.todos.every(validTodo) ||
      new Set(value.data.todos.map((item) => item.id)).size !== value.data.todos.length ||
      !Array.isArray(value.data.notes) || !value.data.notes.every(validNote) ||
      new Set(value.data.notes.map((item) => item.id)).size !== value.data.notes.length ||
      !Array.isArray(value.data.orders) || !value.data.orders.every(validOrder) ||
      new Set(value.data.orders.map((item) => item.id)).size !== value.data.orders.length) {
    throw new Error("备份中的待办、笔记或点单数据格式无效。");
  }
  if (!hasOnlyKeys(value.rawStorage, STORAGE_KEYS, STORAGE_KEYS) ||
      !STORAGE_KEYS.every((key) => value.rawStorage[key] === null ||
        typeof value.rawStorage[key] === "string")) {
    throw new Error("备份中的原始数据快照格式无效。");
  }

  // 原始快照必须与可导入的三类数据一致，防止把损坏数据对应的空数组
  // 当成有效备份导入，从而覆盖仍可人工恢复的原始字符串。
  const dataByStorageKey = {
    xx_todos: value.data.todos,
    xx_notes: value.data.notes,
    xx_orders: value.data.orders
  };
  for (const key of STORAGE_KEYS) {
    const raw = value.rawStorage[key];
    if (raw === null) {
      if (dataByStorageKey[key].length !== 0) {
        throw new Error("备份中的原始快照与可导入数据不一致，已拒绝导入。");
      }
      continue;
    }
    let stored;
    try {
      stored = JSON.parse(raw);
    } catch {
      throw new Error("备份包含损坏的原始数据快照。该文件可留作人工恢复，但不能作为普通数据备份导入。");
    }
    const validator = key === "xx_todos" ? validTodo :
      key === "xx_notes" ? validNote : validOrder;
    if (!Array.isArray(stored) || !stored.every(validator) ||
        !sameJsonValue(stored, dataByStorageKey[key])) {
      throw new Error("备份中的原始快照与可导入数据不一致，已拒绝导入。");
    }
  }
  return value;
}

function downloadBackup() {
  try {
    const content = JSON.stringify(makeBackup(), null, 2);
    const blob = new Blob([content], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "xiaoxuan-backup-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json";
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    backupExportedThisSession = !recoveryRequired;
    $("backupStatus").textContent = recoveryRequired
      ? "已导出原始恢复快照（仅供人工恢复，不是可直接导入的有效备份）。请妥善保管文件；清空操作已锁定。"
      : "已生成 JSON 备份文件。请确认文件已保存到安全位置。";
    return true;
  } catch {
    alert("备份文件生成失败。本机数据未被修改。");
    return false;
  }
}

function saveSnapshot(label,snapshot) {
  const key=SNAPSHOT_PREFIX+Date.now()+"_"+Math.random().toString(36).slice(2,8);
  const raw=JSON.stringify({createdAt:new Date().toISOString(),label,rawStorage:snapshot});
  try{localStorage.setItem(key,raw);if(localStorage.getItem(key)!==raw)throw Error("snapshot verify failed");pruneOldSnapshots();refreshSnapshotPicker();return key;}
  catch{try{localStorage.removeItem(key);}catch{}alert("独立本机快照保存失败（可能空间不足），操作已取消，原数据未修改。");return null;}
}
function sameRawSnapshot(a,b){return !!a&&!!b&&STORAGE_KEYS.every(k=>a[k]===b[k]);}
function markTabStale(){
  staleTabDetected=true;const w=$("storageWarning");
  if(w){w.hidden=false;w.textContent="另一个标签页已修改数据。当前页面已锁定写入，请刷新后继续。";}
}
async function withStorageWriteLock(label,work){
  if(staleTabDetected){alert("当前页面已过期，请刷新后再"+label+"。");return false;}
  if(!navigator.locks||typeof navigator.locks.request!=="function"){alert("浏览器不支持跨标签页安全锁，本次操作已取消以防覆盖。请使用最新版 iPhone Safari。");return false;}
  try{return await navigator.locks.request(STORAGE_LOCK_NAME,async()=>{
    if(!sameRawSnapshot(readRawSnapshot(),lastKnownRawSnapshot)){markTabStale();alert("另一个标签页已先修改数据，本次操作取消。请刷新页面。");return false;}
    await work();lastKnownRawSnapshot=readRawSnapshot();return true;
  });}catch(e){alert(label+"失败："+(e.message||"本机存储异常"));return false;}
}
function pruneOldSnapshots(){
  const normal=[];
  try{
    for(let i=0;i<localStorage.length;i++){
      const key=localStorage.key(i);
      if(!key||!key.startsWith(SNAPSHOT_PREFIX))continue;
      const item=JSON.parse(localStorage.getItem(key));
      if(item&&item.label!=="损坏数据原文")normal.push({key,createdAt:item.createdAt||""});
    }
    normal.sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
    normal.slice(6).forEach(item=>localStorage.removeItem(item.key));
  }catch{/* 新快照已保存；清理旧快照失败不影响当前数据。 */}
}

function getSnapshotList(){
  const snapshots=[];
  for(let i=0;i<localStorage.length;i++){
    const key=localStorage.key(i);
    if(!key||(!key.startsWith(SNAPSHOT_PREFIX)&&!LEGACY_SNAPSHOT_KEYS.includes(key)))continue;
    try{
      const parsed=JSON.parse(localStorage.getItem(key));
      const item=parsed&&parsed.rawStorage?parsed:{label:"旧版本机快照",createdAt:"",rawStorage:parsed};
      validateRawSnapshot(item.rawStorage);
      snapshots.push({key,item,isCorrupt:item.label==="损坏数据原文"});
    }catch(error){
      snapshots.push({key,item:{label:"无法读取的快照",createdAt:"",rawStorage:null},isCorrupt:false,invalid:true});
    }
  }
  return snapshots.sort((a,b)=>(b.item.createdAt||"").localeCompare(a.item.createdAt||""));
}
function refreshSnapshotPicker(){
  const picker=$("restoreSnapshotSelect");if(!picker)return;
  const previous=picker.value;
  picker.replaceChildren();
  const snapshots=getSnapshotList();
  if(!snapshots.length){
    const option=document.createElement("option");option.value="";option.textContent="暂无本机快照";picker.append(option);picker.disabled=true;return;
  }
  snapshots.forEach(({key,item,isCorrupt,invalid})=>{
    const option=document.createElement("option");option.value=key;
    const date=item.createdAt?new Date(item.createdAt).toLocaleString():"旧版/未知时间";
    option.textContent=(isCorrupt?"⚠ 损坏原文 · ":invalid?"不可读取 · ":"")+date+" · "+(item.label||"本机快照");
    picker.append(option);
  });
  picker.disabled=false;
  if(snapshots.some(item=>item.key===previous))picker.value=previous;
}
async function restoreSnapshotWithRollback(target,label){
  const before=readRawSnapshot();
  const rollbackKey=saveSnapshot("恢复前回滚",before);
  if(!rollbackKey)throw new Error("恢复前快照保存失败，未更改当前数据。");
  try{
    STORAGE_KEYS.forEach(key=>{if(target[key]===null)localStorage.removeItem(key);else localStorage.setItem(key,target[key]);});
    if(!sameRawSnapshot(readRawSnapshot(),target))throw new Error("写入后校验不一致");
  }catch(writeError){
    try{
      STORAGE_KEYS.forEach(key=>{if(before[key]===null)localStorage.removeItem(key);else localStorage.setItem(key,before[key]);});
      if(!sameRawSnapshot(readRawSnapshot(),before))throw new Error("回滚后校验不一致");
    }catch(rollbackError){
      throw new Error(label+"失败，自动回滚也失败。操作前快照仍保存在本机（"+rollbackKey+"），请勿清理浏览器数据。");
    }
    throw new Error(label+"失败，已成功回滚到操作前数据。恢复快照仍保留。");
  }
}
async function restoreSnapshotByKey(snapshotKey){
  const found=getSnapshotList().find(snapshot=>snapshot.key===snapshotKey);
  if(!found){alert("找不到所选本机快照，请刷新列表后重试。");return false;}
  if(found.invalid||!found.item.rawStorage){alert("所选快照无法读取，未执行恢复。");return false;}
  let target;try{target=validateRawSnapshot(found.item.rawStorage);}catch(e){alert("快照格式无效："+e.message);return false;}
  const label=(found.item.label||"本机快照")+(found.isCorrupt?"（损坏原文）":"");
  if(!confirm("确定恢复 "+label+" 吗？当前三类数据将被替换；恢复前会另存当前数据。"))return false;
  const ok=await withStorageWriteLock("恢复快照",()=>restoreSnapshotWithRollback(target,label));
  if(ok){refreshSnapshotPicker();window.location.reload();}
  return ok;
}
async function restoreLatestSnapshot(){
  const latest=getSnapshotList()[0];
  if(!latest){alert("没有可恢复的本机快照。");return false;}
  return restoreSnapshotByKey(latest.key);
}
window.addEventListener("storage",e=>{
  if(e.key===null||STORAGE_KEYS.includes(e.key)){try{if(!sameRawSnapshot(readRawSnapshot(),lastKnownRawSnapshot))markTabStale();}catch{markTabStale();}}
});
window.addEventListener("storage",e=>{
  if(e.key===null||STORAGE_KEYS.includes(e.key)){try{if(!sameRawSnapshot(readRawSnapshot(),lastKnownRawSnapshot))markTabStale();}catch{markTabStale();}}
});

function validateRawSnapshot(snapshot) {
  if (!hasOnlyKeys(snapshot, STORAGE_KEYS, STORAGE_KEYS) ||
      !STORAGE_KEYS.every((key) => snapshot[key] === null || typeof snapshot[key] === "string")) {
    throw new Error("本机恢复快照格式无效，未执行恢复。");
  }
  return snapshot;
}

function restoreLocalSnapshot(snapshotKey,label){
  const found=getSnapshotList().find(snapshot=>snapshot.key===snapshotKey);
  if(!found||found.invalid){alert("没有找到可读取的"+label+"。");return;}
  let target;try{target=validateRawSnapshot(found.item.rawStorage);}catch(e){alert("快照无效："+e.message);return;}
  if(!confirm("确定恢复"+label+"吗？当前数据会被替换，恢复前将另存当前数据。"))return;
  withStorageWriteLock("恢复快照",()=>restoreSnapshotWithRollback(target,label))
    .then(ok=>{if(ok){refreshSnapshotPicker();window.location.reload();}});
}

async function importBackup(file) {
  if (!file) return;
  try {
    const parsed = validateBackup(JSON.parse(await file.text()));
    const counts = {
      todos: parsed.data.todos.length,
      notes: parsed.data.notes.length,
      orders: parsed.data.orders.length
    };
    const summary = "即将导入以下数据：\n待办：" + counts.todos +
      " 条\n笔记：" + counts.notes + " 条\n点单：" + counts.orders +
      " 条\n\n导入会替换当前三类本机数据。确认继续吗？";
    if (!confirm(summary)) return;
    const saved=await withStorageWriteLock("导入数据",async()=>{
      const before=readRawSnapshot();if(!saveSnapshot("导入前快照",before))throw Error("导入前快照保存失败");
      try{
        localStorage.setItem("xx_todos",JSON.stringify(parsed.data.todos));
        localStorage.setItem("xx_notes",JSON.stringify(parsed.data.notes));
        localStorage.setItem("xx_orders",JSON.stringify(parsed.data.orders));
      }catch(err){
        try{STORAGE_KEYS.forEach(k=>{if(before[k]===null)localStorage.removeItem(k);else localStorage.setItem(k,before[k]);});}
        catch{throw Error("导入和自动回滚均失败；独立快照仍保留。");}
        throw err;
      }
    });
    if(!saved)return;
    todos=parsed.data.todos;notes=parsed.data.notes;orders=parsed.data.orders;
    storageIssues=[];recoveryRequired=false;backupExportedThisSession=false;
    $("backupStatus").textContent="导入成功。导入前数据已保存在独立本机快照中。";render();
  } catch (error) {
    alert("导入失败：" + (error.message || "文件无法读取") + " 当前数据未被主动覆盖。");
  } finally {
    $("importFile").value = "";
  }
}

// 读取时若发现损坏数据，先保留原始字符串并禁止普通写入，直到成功导入有效备份。



// 仅在本地数据损坏/不兼容时提供安全重置。先导出原始字符串，用户确认已保存后才清除。
function downloadCorruptRecoveryFile(raw){
  const recoveryFile={
    format:BACKUP_FORMAT,
    version:BACKUP_VERSION,
    exportedAt:new Date().toISOString(),
    recoveryOnly:true,
    reason:"corrupt-data-safe-reset",
    // 保留原始字符串；损坏 JSON 不能作为普通备份导入，文件仅供人工恢复/排障。
    rawStorage:raw
  };
  const blob=new Blob([JSON.stringify(recoveryFile,null,2)],{type:"application/json;charset=utf-8"});
  const url=URL.createObjectURL(blob);
  const link=document.createElement("a");
  link.href=url;
  link.download="xiaoxuan-corrupt-recovery-"+new Date().toISOString().replace(/[:.]/g,"-")+".json";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(()=>URL.revokeObjectURL(url),1500);
}

// 安全重置必须先导出损坏原文文件，并由用户确认文件已保存；取消/失败时不清除本机数据。
async function safeResetCorruptData(){
  if(!recoveryRequired)return;
  let raw;try{raw=readRawSnapshot();}catch{alert("无法读取损坏原文，重置已取消。");return;}
  try{downloadCorruptRecoveryFile(raw);}catch(error){alert("损坏原文文件导出失败，重置已取消。本机数据未修改。"+(error.message||""));return;}
  const fileSaved=confirm("已开始下载损坏数据原文恢复文件（JSON）。请检查 Safari 下载/文件 App，确认文件已实际保存。\n\n只有确认文件已保存，才继续本机快照保存与安全重置。若下载被取消或找不到文件，请点取消，原数据会保留。\n\n确认文件已保存？");
  if(!fileSaved){alert("未确认恢复文件已保存，安全重置已取消。本机损坏数据保持不变。");return;}
  const saved=await withStorageWriteLock("保存损坏原文",async()=>{
    const key=SNAPSHOT_PREFIX+"corrupt_"+Date.now()+"_"+Math.random().toString(36).slice(2,8);
    const value=JSON.stringify({createdAt:new Date().toISOString(),label:"损坏数据原文",rawStorage:raw});
    localStorage.setItem(key,value);
    if(localStorage.getItem(key)!==value){localStorage.removeItem(key);throw Error("独立快照回读核验失败");}
    pruneOldSnapshots();
  });
  if(!saved){alert("独立本机快照保存失败，重置已取消，损坏原文保持不变。");return;}
  refreshSnapshotPicker();
  if(!confirm("恢复文件已由你确认保存，独立本机快照也已回读核验。确定清除损坏数据吗？取消则保留原数据和两份恢复副本。"))return;
  const cleared=await withStorageWriteLock("安全重置",async()=>{
    if(!sameRawSnapshot(readRawSnapshot(),raw))throw Error("确认期间数据发生变化，已取消重置。请刷新后重试。");
    STORAGE_KEYS.forEach(k=>localStorage.removeItem(k));
  });
  if(cleared){alert("损坏数据已清除。恢复文件在你选择的下载位置；本机原文快照可通过“恢复所选快照”找回。");window.location.reload();}
}

async function saveList(key,value){
  if(recoveryRequired){alert("检测到本机数据异常，普通编辑已锁定。请先恢复或安全重置。");return false;}
  const ok=await withStorageWriteLock("保存数据",async()=>localStorage.setItem(key,JSON.stringify(value)));
  if(ok)backupExportedThisSession=false;return ok;
}

let todos = readList("xx_todos", validTodo);
let notes = readList("xx_notes", validNote);
let orders = readList("xx_orders", validOrder);
lastKnownRawSnapshot=readRawSnapshot();

const makeId = () =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

function updateStats() {
  $("todoCount").textContent = todos.filter((item) => !item.done).length;
  $("doneCount").textContent = todos.filter((item) => item.done).length;
  $("noteCount").textContent = notes.length;
}

function renderTodos() {
  const list = $("todoList");
  list.replaceChildren();
  $("todoEmpty").hidden = todos.length > 0;

  todos.forEach((todo) => {
    const item = document.createElement("li");
    item.className = "task-item" + (todo.done ? " done" : "");

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = todo.done;
    checkbox.setAttribute("aria-label", "完成待办");
    checkbox.addEventListener("change", async () => {
      const previous = todo.done;
      todo.done = checkbox.checked;
      if (!await saveList("xx_todos", todos)) {
        todo.done = previous;
        checkbox.checked = previous;
        return;
      }
      render();
    });

    const text = document.createElement("span");
    text.className = "task-text";
    text.textContent = todo.text;

    const remove = document.createElement("button");
    remove.className = "remove";
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", "删除待办");
    remove.addEventListener("click", async () => {
      const next = todos.filter((entry) => entry.id !== todo.id);
      if (await saveList("xx_todos", next)) {
        todos = next;
        render();
      }
    });

    item.append(checkbox, text, remove);
    list.append(item);
  });
}

function renderOrders() {
  const list = $("orderList");
  list.replaceChildren();
  $("orderEmpty").hidden = orders.length > 0;

  orders.forEach((order) => {
    const item = document.createElement("li");
    item.className = "order-item";

    const main = document.createElement("div");
    main.className = "order-main";

    const name = document.createElement("strong");
    name.textContent = order.name + " × " + order.qty;

    const remove = document.createElement("button");
    remove.className = "remove";
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", "删除商品");
    remove.addEventListener("click", async () => {
      const next = orders.filter((entry) => entry.id !== order.id);
      if (await saveList("xx_orders", next)) {
        orders = next;
        renderOrders();
      }
    });

    main.append(name, remove);

    const meta = document.createElement("div");
    meta.className = "order-meta";
    meta.textContent =
      [order.spec, order.remark].filter(Boolean).join(" · ") ||
      "未填写规格和备注";

    item.append(main, meta);
    list.append(item);
  });
}

function renderNotes() {
  const list = $("noteList");
  list.replaceChildren();
  $("noteEmpty").hidden = notes.length > 0;

  notes.forEach((note) => {
    const item = document.createElement("li");
    item.className = "note-item";

    const text = document.createElement("span");
    text.textContent = note.text;

    const remove = document.createElement("button");
    remove.className = "remove";
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", "删除笔记");
    remove.addEventListener("click", async () => {
      const next = notes.filter((entry) => entry.id !== note.id);
      if (await saveList("xx_notes", next)) {
        notes = next;
        render();
      }
    });

    item.append(text, remove);
    list.append(item);
  });
}

function render() {
  renderTodos();
  renderOrders();
  renderNotes();
  updateStats();
  const warning = $("storageWarning");
  if (warning) {
    warning.hidden = !recoveryRequired;
    warning.textContent = recoveryRequired
      ? "检测到本机数据异常（" + storageIssues.join("、") + "）。原始内容仍保留，普通编辑已锁定。可先导入有效备份；若没有可用备份，可使用下方安全重置，先导出原始恢复文件。"
      : "数据仅保存在当前浏览器。导出的 JSON 可能包含私人内容，请妥善保管。";
  }
  const safeResetButton = $("safeResetCorruptData");
  if (safeResetButton) {
    safeResetButton.hidden = !recoveryRequired;
  }
}

// 四个主页面之间切换。
document.querySelectorAll(".tab").forEach((button) => {
  button.addEventListener("click", async () => {
    document.querySelectorAll(".tab").forEach((tab) => {
      tab.classList.toggle("active", tab === button);
    });
    document.querySelectorAll(".panel").forEach((panel) => {
      panel.classList.toggle("active", panel.id === button.dataset.panel);
    });
  });
});

// 新增待办：只有成功保存后才清空输入框。
$("todoForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = $("todoInput").value.trim();
  if (!text) return;

  const next = [{ id: makeId(), text, done: false }, ...todos];
  if (await saveList("xx_todos", next)) {
    todos = next;
    $("todoInput").value = "";
    render();
  }
});

// 新增笔记。
$("noteForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = $("noteInput").value.trim();
  if (!text) return;

  const next = [{ id: makeId(), text }, ...notes];
  if (await saveList("xx_notes", next)) {
    notes = next;
    $("noteInput").value = "";
    render();
  }
});

// 新增点单商品，数量限制为 1 至 99 的整数。
$("orderForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = $("itemInput").value.trim();
  if (!name) return;

  const rawQuantity = Number($("qtyInput").value);
  const quantity = Number.isFinite(rawQuantity)
    ? Math.max(1, Math.min(99, Math.floor(rawQuantity)))
    : 1;

  const next = [...orders, {
    id: makeId(),
    name,
    spec: $("specInput").value.trim(),
    qty: quantity,
    remark: $("remarkInput").value.trim()
  }];

  if (await saveList("xx_orders", next)) {
    orders = next;
    $("itemInput").value = "";
    $("specInput").value = "";
    $("qtyInput").value = "1";
    $("remarkInput").value = "";
    renderOrders();
  }
});

// 复制点单清单；不触发订单提交或支付。
$("copyOrder").addEventListener("click", async () => {
  if (!orders.length) {
    alert("清单还是空的");
    return;
  }

  const text = "我的点单清单：\n" +
    orders.map((order, index) =>
      `${index + 1}. ${order.name} × ${order.qty}` +
      `${order.spec ? "（" + order.spec + "）" : ""}` +
      `${order.remark ? "，备注：" + order.remark : ""}`
    ).join("\n") +
    "\n\n请在商家小程序中核对价格和信息。";

  try {
    await navigator.clipboard.writeText(text);
    $("copyOrder").textContent = "已复制";
  } catch {
    alert("当前浏览器不允许自动复制，请检查浏览器权限后重试。");
  }
});

// 离线演示对话，不调用真正的大模型。
function makeReply(input) {
  const message = input.trim();

  if (/复习|学习|提醒|明天|待办/.test(message)) {
    const task = message.replace(/^(请)?(提醒我|帮我记得|记一下|添加待办)?/, "").trim() || message;
    return "我可以先把它加入今日清单。请到「今日」页面检查后手动添加：\n" +
      task +
      "\n\n提示：当前为离线演示，尚不能识别日期或创建系统提醒。";
  }

  if (/点单|外卖|菜单|买/.test(message)) {
    return "我可以帮你整理点单内容。请打开「点单」页，填写商品、规格、数量和备注。之后你自己去商家小程序核对并提交。";
  }

  if (/你好|嗨|在吗/.test(message)) {
    return "在的。你可以让我帮你整理待办、记事或点单清单。当前是离线演示版。";
  }

  return "我收到你的内容了。目前还没有接入真正的 AI 服务，所以不能可靠理解复杂指令。你可以先试试「今日」「点单」和「记事」功能。";
}

function addBubble(text, role) {
  const bubble = document.createElement("div");
  bubble.className = "bubble " + role;
  bubble.textContent = text;
  $("chatLog").append(bubble);
  $("chatLog").scrollTop = $("chatLog").scrollHeight;
}

$("chatForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("chatInput");
  const message = input.value.trim();
  if (!message) return;

  addBubble(message, "user");
  input.value = "";
  window.setTimeout(() => addBubble(makeReply(message), "bot"), 180);
});

// 清空前必须先导出；首次点击只生成备份，不会清空数据。
// 网页无法得知下载是否真的保存成功（取消保存也会走到这里），
// 所以清空前必须让用户明确确认已在「文件」App 看到备份文件，取消则不清空。
async function clearLocalData() {
  if (recoveryRequired) {
    alert("检测到本机存在损坏数据，清空操作已锁定。请先导入有效备份或使用安全重置。");
    return;
  }
  if (!backupExportedThisSession) {
    if (downloadBackup()) alert("已生成备份。确认文件保存后，再次点击清空并确认。");
    return;
  }
  if (!confirm("请先确认：你已经在「文件」App 里看到刚导出的备份文件了吗？没看到就点取消，先重新导出并保存。")) return;
  if (!confirm("确定清空本机待办、笔记和点单清单吗？")) return;
  const cleared = await withStorageWriteLock("清空数据", async () => {
    const before = readRawSnapshot();
    if (!saveSnapshot("清空前快照", before)) throw new Error("清空前独立快照保存失败");
    try {
      STORAGE_KEYS.forEach((key) => localStorage.removeItem(key));
    } catch (error) {
      try {
        STORAGE_KEYS.forEach((key) => {
          if (before[key] === null) localStorage.removeItem(key);
          else localStorage.setItem(key, before[key]);
        });
      } catch {
        throw new Error("清空与自动回滚均失败；独立快照仍保留，请勿清理浏览器数据。");
      }
      throw error;
    }
  });
  if (cleared) {
    todos = []; notes = []; orders = [];
    storageIssues = []; recoveryRequired = false; backupExportedThisSession = false;
    render();
  }
}
$("clearData").addEventListener("click", clearLocalData);

$("exportData").addEventListener("click", downloadBackup);
$("safeResetCorruptData").addEventListener("click", safeResetCorruptData);
$("importData").addEventListener("click", async () => $("importFile").click());
$("restoreLatestSnapshot").addEventListener("click", async () => {
  const key=$("restoreSnapshotSelect").value;
  if(key)await restoreSnapshotByKey(key);
});
refreshSnapshotPicker();
$("importFile").addEventListener("change", (event) => importBackup(event.target.files[0]));

render();