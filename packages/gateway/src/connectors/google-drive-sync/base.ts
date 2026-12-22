// The service id and the Drive document types the sync modules share.

export type DriveFileOwner = {
  displayName?: string;
  emailAddress?: string;
};

export type DriveFile = {
  id?: string;
  name?: string;
  mimeType?: string;
  modifiedTime?: string;
  webViewLink?: string;
  size?: string;
  description?: string;
  trashed?: boolean;
  owners?: DriveFileOwner[];
};
export const SERVICE_ID = "google_drive";
