#!/usr/bin/env bash
# Sets a new password for an existing super admin. The password is typed here (hidden), hashed on this machine,
# and only the hash is sent to a one-off run of the migrate job (which has the database secret). Never prints the password.
# Usage: infra/reset-owner-password.sh <email> [production|staging]   (run from the repo root, after npm install)
set -eu
EMAIL=${1:?usage: reset-owner-password.sh <email> [production|staging]}; ENVN=${2:-production}
G=${GCLOUD:-gcloud}; P=${PROJECT:-orbital-ship-515911-f1}; R=${REGION:-me-central1}
read -rsp "New password for $EMAIL (12+ characters): " PW; echo
read -rsp "Again: " PW2; echo
[ "$PW" = "$PW2" ] || { echo "Passwords differ."; exit 1; }
[ ${#PW} -ge 12 ] || { echo "Too short."; exit 1; }
HASH=$(PW="$PW" node --input-type=module -e 'import { PasswordHasher } from "@nestjs/authentication"; console.log(await new PasswordHasher().hash(process.env.PW))')
unset PW PW2
JS='const {Client}=require("pg");(async()=>{const c=new Client({connectionString:process.env.DATABASE_URL});await c.connect();const r=await c.query(`UPDATE "User" SET "passwordHash"=$1 WHERE email=$2 AND role=$3 RETURNING email`,[process.env.RESET_HASH,process.env.RESET_EMAIL,"SUPER_ADMIN"]);console.log("UPDATED",r.rowCount,r.rows.map(x=>x.email).join());if(!r.rowCount){const a=await c.query(`SELECT email FROM "User" WHERE role=$1`,["SUPER_ADMIN"]);console.log("SUPER_ADMINS",a.rows.map(x=>x.email).join())}await c.end()})().catch(e=>{console.error(e.message);process.exit(1)})'
$G run jobs execute "radius-migrate-$ENVN" --region "$R" --project "$P" --wait \
  --update-env-vars "^#^RESET_HASH=$HASH#RESET_EMAIL=$EMAIL" \
  --args="^@^node@-e@$JS"
