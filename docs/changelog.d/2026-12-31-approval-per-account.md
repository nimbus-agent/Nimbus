- **2026-12-31: an approval counts only for the account that was signed in when Nimbus asked.**
  Until now, a change approved while you signed in to another account of the same connector was sent to the new
  account. Now a new sign-in, a changed credential or the removal of the connector refuses what is being asked:
  nothing is sent, the refusal is recorded, and Nimbus says to ask again. This holds for every connector, extension and
  own MCP server. A Terraform run also watches the AWS, Azure, Google Cloud and HashiCorp Vault sign-ins it uses, and
  importing a backup refuses every open question.
  **Stated bounds:** signing in again with a new token of the same account refuses too. A sign-in after your answer,
  while the call is already on its way, does not stop it. The cloud command lines' own sign-ins are not seen.
  **Who must act:** nobody.
