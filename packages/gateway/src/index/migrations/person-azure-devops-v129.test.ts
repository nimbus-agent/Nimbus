import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { runIndexedSchemaMigrations } from "./runner.ts";

const people = (db: Database): unknown[] =>
  db.query("SELECT id, display_name, monday_user_id, azure_devops_id FROM person").all();

test("V129 adds the Azure DevOps account and keeps everyone; a second run changes nothing", () => {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 128);
  db.run(
    "INSERT INTO person (id, display_name, monday_user_id, linked) VALUES ('p1', 'Ada', '7', 1)",
  );

  runIndexedSchemaMigrations(db, 129);
  const ada = { id: "p1", display_name: "Ada", monday_user_id: "7", azure_devops_id: null };
  expect(people(db)).toEqual([ada]);

  db.run("UPDATE person SET azure_devops_id = 'guid-1'");
  db.run("PRAGMA user_version = 128");
  runIndexedSchemaMigrations(db, 129);
  expect(people(db)).toEqual([{ ...ada, azure_devops_id: "guid-1" }]);
  db.close();
});
