#!/bin/sh
# Tạo file migration rỗng: migrations/<timestamp>_<name>.sql
set -eu
name="$1"
ts=$(date +%Y%m%d%H%M%S)
printf -- '-- up\n\n-- down\n' > "migrations/${ts}_${name}.sql"
echo "migrations/${ts}_${name}.sql"
