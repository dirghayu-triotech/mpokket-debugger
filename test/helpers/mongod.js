// Throwaway mongod for tests: temp data dir, random port, 127.0.0.1 only.
// Never touches the developer's real mongod on 27017.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { MongoClient, ObjectId } from "mongodb";

export function mongodAvailable() {
  try { execFileSync("mongod", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
}

const freePort = () => new Promise(res => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });

export async function startMongod({ auth }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lab-mongod-"));
  const port = await freePort();
  const args = ["--dbpath", dir, "--port", String(port), "--bind_ip", "127.0.0.1", "--quiet", "--nounixsocket"];
  if (auth) args.push("--auth");
  const proc = spawn("mongod", args, { stdio: "ignore" });
  const base = `mongodb://127.0.0.1:${port}`;
  const deadline = Date.now() + 30000;
  for (;;) {
    const c = new MongoClient(base, { serverSelectionTimeoutMS: 500, directConnection: true });
    try { await c.connect(); await c.db("admin").command({ ping: 1 }); await c.close(); break; }
    catch { await c.close().catch(() => {}); if (Date.now() > deadline) { proc.kill("SIGKILL"); throw new Error("test mongod did not start"); } await new Promise(r => setTimeout(r, 200)); }
  }
  const users = {};
  let adminUrl = base + "/?directConnection=true";
  if (auth) {
    // localhost exception: the first user may be created without credentials
    const c = new MongoClient(adminUrl); await c.connect();
    await c.db("admin").command({ createUser: "root", pwd: "rootPw-Secret-111", roles: ["root"] });
    await c.close();
    adminUrl = `mongodb://root:rootPw-Secret-111@127.0.0.1:${port}/?authSource=admin&directConnection=true`;
    const a = new MongoClient(adminUrl); await a.connect();
    await a.db("admin").command({ createUser: "reader", pwd: "readerPw-Secret-222", roles: [{ role: "read", db: "labtest" }] });
    await a.db("admin").command({ createUser: "writer", pwd: "writerPw-Secret-333", roles: [{ role: "readWrite", db: "labtest" }] });
    await a.db("admin").command({ createUser: "dbadmin", pwd: "dbadminPw-Secret-444", roles: [{ role: "dbAdmin", db: "labtest" }] });
    await a.close();
    users.reader = `mongodb://reader:readerPw-Secret-222@127.0.0.1:${port}/labtest?authSource=admin&directConnection=true`;
    users.writer = `mongodb://writer:writerPw-Secret-333@127.0.0.1:${port}/labtest?authSource=admin&directConnection=true`;
    users.dbadmin = `mongodb://dbadmin:dbadminPw-Secret-444@127.0.0.1:${port}/labtest?authSource=admin&directConnection=true`;
    users.badPassword = `mongodb://reader:WRONG-Secret-999@127.0.0.1:${port}/labtest?authSource=admin&directConnection=true`;
  } else {
    users.noauth = `mongodb://127.0.0.1:${port}/labtest?directConnection=true`;
  }
  return {
    port, adminUrl, users,
    async seed() {
      const c = new MongoClient(adminUrl); await c.connect();
      const db = c.db("labtest");
      const ids = await seedCall(db);
      await c.close();
      return ids;
    },
    async stop() { proc.kill("SIGTERM"); await new Promise(r => proc.once("exit", r)); fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

/** A synthetic call (no real customer data) shaped like the production collections. */
export async function seedCall(db) {
  const tid = new ObjectId(), caId = new ObjectId(), noResultTid = new ObjectId(), noCrmTid = new ObjectId(), emptyTid = new ObjectId();
  const segs = [
    { role: "Agent", time: "00:02", offset: 2.1, text: "Hello, I am calling from mPokket regarding your loan." },
    { role: "Customer", time: "00:06", offset: 6.0, text: "Yes, tell me." },
    { role: "Agent", time: "00:10", offset: 10.2, text: "Your overdue amount is 2500 rupees and it is 12 days overdue." },
    { role: "Customer", time: "00:15", offset: 15.4, text: "I will pay tomorrow." }
  ];
  const at = new Date("2026-12-01T10:00:00Z");
  await db.collection("transcriptions").insertMany([
    { _id: tid, fileBaseName: "test-file-0001", USERID: "U1", rediarization: JSON.stringify(segs), callDate: at },
    { _id: noResultTid, fileBaseName: "test-file-0002", USERID: "U2", rediarization: JSON.stringify(segs), callDate: at },
    { _id: noCrmTid, fileBaseName: "test-file-0003", USERID: "U3", rediarization: JSON.stringify(segs), callDate: at },
    { _id: emptyTid, fileBaseName: "test-file-0004", USERID: "U4", rediarization: "[]", diarization: "", callDate: at }
  ]);
  const crm = { OverdueAmount: "2500", OverdueDate: "12", campaign: "SE_Collection_08_14", PaidStatus: "Unpaid" };
  await db.collection("customerdocumentlogs").insertMany([
    { transcriptionId: tid, customerDocument: crm, createdAt: at },
    { transcriptionId: noResultTid, customerDocument: crm, createdAt: at },
    { transcriptionId: emptyTid, customerDocument: crm, createdAt: at }
  ]);
  const notes = "PASS.\nSpeaker type: CUSTOMER (ACTUAL USER); Overdue bucket: 08-14";
  const result = [{
    "Opening & Closing": { overallStatus: "PASS", subParameters: [{ parameter: "Opening", status: "PASS", reason_notes: notes, conditionResults: {
      "Brand mentioned": { status: "PASS", evidence: "Agent 00:02 – Hello, I am calling from mPokket", reason: "Brand said in opening", reason_notes: notes, timeStamp: "00:02" } } }] },
    "Negotiation": { overallStatus: "FAIL", subParameters: [{ parameter: "Discount pitch", status: "FAIL", reason_notes: notes, conditionResults: {
      "Discount offered": { status: "FAIL", evidence: "", reason: "No discount offered", reason_notes: notes, timeStamp: "" } } }] }
  }];
  await db.collection("calladherences").insertOne({ _id: caId, transcriptionId: tid, callUuid: "TESTUUID0001", response: JSON.stringify(result), usedLlm: "gpt-4.1-mini", createdAt: at, updatedAt: at });
  const promptAt = new Date("2026-11-01T00:00:00Z");
  await db.collection("qaparametertaxonomies").insertMany([
    { parameter: "Opening & Closing", parameterIndex: 1, isActive: true, subParameters: [{ name: "Opening", order: 1, conditions: [{
      conditionName: "Brand mentioned", conditionDefinition: "Agent says the brand", order: 1, updatedAt: promptAt,
      promptActualUser: "- PASS when the agent says mPokket in the opening. FAIL otherwise.\n- Valid examples: mPokket, mPocket.",
      promptThirdPartyRelated: "- PASS when the brand is said.", promptThirdPartyUnrelated: "- PASS always." }] }] },
    { parameter: "Negotiation", parameterIndex: 2, isActive: true, subParameters: [{ name: "Discount pitch", order: 1, conditions: [{
      conditionName: "Discount offered", conditionDefinition: "Discount pitched", order: 1, updatedAt: new Date("2026-12-05T00:00:00Z"),
      promptActualUser: "## Rules\n- If DPD is above 30, the agent must pitch a discount.\n- If DPD is 30 or less, mark PASS.",
      promptThirdPartyRelated: "- PASS.", promptThirdPartyUnrelated: "- PASS." }] }] }
  ]);
  await db.collection("qaglobalrules").insertOne({ singletonKey: "global", purpose: "test rules", speakerClassification: [
    { key: "CUSTOMER (ACTUAL USER)", description: "CUSTOMER (ACTUAL USER): the borrower speaks about their own loan. Salutations alone are not identity proof." },
    { key: "THIRD PERSON (RELATED)", description: "THIRD PERSON (RELATED): the speaker says they know the borrower or can pass a message." },
    { key: "THIRD PERSON (UNRELATED)", description: "THIRD PERSON (UNRELATED): the speaker says they do not know the borrower and no later connection is shown." }] });
  return { tid: String(tid), caId: String(caId), noResultTid: String(noResultTid), noCrmTid: String(noCrmTid), emptyTid: String(emptyTid), callUuid: "TESTUUID0001" };
}
