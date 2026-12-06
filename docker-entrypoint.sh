#!/bin/sh
set -e

# The password pepper (apps/server/src/auth.ts). Without PASSWORD_PEPPER or PASSWORD_PEPPER_FILE,
# make one once in the secrets volume, which is kept apart from the database.
if [ -z "$PASSWORD_PEPPER" ] && [ -z "$PASSWORD_PEPPER_FILE" ]; then
  PASSWORD_PEPPER_FILE=/app/secrets/password-pepper
  if [ ! -s "$PASSWORD_PEPPER_FILE" ]; then
    umask 077
    node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))" > "$PASSWORD_PEPPER_FILE"
    echo "Made a new password pepper in $PASSWORD_PEPPER_FILE. Back it up with the database."
  fi
  export PASSWORD_PEPPER_FILE
fi

# The session secret, which signs the session cookie (apps/server/src/config.ts). Without
# JWT_SECRET or JWT_SECRET_FILE, make one once in the same volume, so that everyone stays signed in
# across restarts. Compose passes an unset JWT_SECRET as an empty string, hence -z.
if [ -z "$JWT_SECRET" ] && [ -z "$JWT_SECRET_FILE" ]; then
  JWT_SECRET_FILE=/app/secrets/jwt-secret
  if [ ! -s "$JWT_SECRET_FILE" ]; then
    umask 077
    node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))" > "$JWT_SECRET_FILE"
    echo "Made a new session secret in $JWT_SECRET_FILE."
  fi
  export JWT_SECRET_FILE
fi

# Apply database migrations, then start the app. Safe to run on every start.
node node_modules/prisma/build/index.js migrate deploy --schema prisma/schema.prisma

exec "$@"
