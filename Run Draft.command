#!/bin/bash
cd "$(dirname "$0")"
which npm >/dev/null 2>&1 || { echo "Please install Node.js first: https://nodejs.org"; exit 1; }
npm run draft
read -p "Draft helper stopped. Press Enter to close..."