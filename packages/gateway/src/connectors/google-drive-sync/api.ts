// The Drive API reads: the change start token, one page of files and one page of changes.

import type { SyncContext } from "../../sync/types.ts";
import { fetchGoogleJson } from "../google-sync-shared.ts";
import { asUnknownObjectRecord } from "../json-unknown.ts";
import type { DriveFile } from "./base.ts";

export type DriveListResponse = {
  nextPageToken?: string;
  files?: DriveFile[];
};

export type DriveChange = {
  fileId?: string;
  removed?: boolean;
  file?: DriveFile;
};

type DriveChangesListResponse = {
  nextPageToken?: string;
  newStartPageToken?: string;
  changes?: DriveChange[];
};

type DriveStartTokenResponse = {
  startPageToken?: string;
};
export const LIST_PAGE_SIZE = 100;
const CHANGES_PAGE_SIZE = 100;

function parseDriveList(json: unknown): DriveListResponse {
  return asUnknownObjectRecord(json);
}

function parseDriveChanges(json: unknown): DriveChangesListResponse {
  return asUnknownObjectRecord(json);
}

function parseStartToken(json: unknown): DriveStartTokenResponse {
  return asUnknownObjectRecord(json);
}

function driveFetchJson(
  ctx: SyncContext,
  accessToken: string,
  url: string,
): Promise<{ json: unknown; bytes: number }> {
  return fetchGoogleJson(ctx, accessToken, url, "Google Drive");
}

export async function getStartPageToken(ctx: SyncContext, accessToken: string): Promise<string> {
  const url = new URL("https://www.googleapis.com/drive/v3/changes/startPageToken");
  url.searchParams.set("supportsAllDrives", "true");
  url.searchParams.set("fields", "startPageToken");
  const { json } = await driveFetchJson(ctx, accessToken, url.toString());
  const t = parseStartToken(json)["startPageToken"];
  if (typeof t !== "string" || t === "") {
    throw new Error("Google Drive sync failed: missing startPageToken");
  }
  return t;
}

export async function listFilesPage(
  ctx: SyncContext,
  accessToken: string,
  q: string,
  pageToken: string | undefined,
): Promise<{ data: DriveListResponse; bytes: number }> {
  const url = new URL("https://www.googleapis.com/drive/v3/files");
  url.searchParams.set("supportsAllDrives", "true");
  url.searchParams.set("includeItemsFromAllDrives", "true");
  url.searchParams.set("pageSize", String(LIST_PAGE_SIZE));
  url.searchParams.set(
    "fields",
    "nextPageToken, files(id, name, mimeType, modifiedTime, webViewLink, size, description, trashed, owners(emailAddress, displayName))",
  );
  url.searchParams.set("q", q);
  if (pageToken !== undefined && pageToken !== "") {
    url.searchParams.set("pageToken", pageToken);
  }
  const { json, bytes } = await driveFetchJson(ctx, accessToken, url.toString());
  return { data: parseDriveList(json), bytes };
}

export async function listChangesPage(
  ctx: SyncContext,
  accessToken: string,
  pageToken: string,
): Promise<{ data: DriveChangesListResponse; bytes: number }> {
  const url = new URL("https://www.googleapis.com/drive/v3/changes");
  url.searchParams.set("supportsAllDrives", "true");
  url.searchParams.set("includeItemsFromAllDrives", "true");
  url.searchParams.set("pageSize", String(CHANGES_PAGE_SIZE));
  url.searchParams.set("pageToken", pageToken);
  url.searchParams.set(
    "fields",
    "nextPageToken,newStartPageToken,changes(removed,fileId,file(id,name,mimeType,modifiedTime,webViewLink,size,description,trashed,owners(emailAddress,displayName)))",
  );
  const { json, bytes } = await driveFetchJson(ctx, accessToken, url.toString());
  return { data: parseDriveChanges(json), bytes };
}
