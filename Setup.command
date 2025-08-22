#!/bin/bash
cd "$(dirname "$0")"
which npm >/dev/null 2>&1 || { echo "Please install Node.js first: https://nodejs.org"; exit 1; }
npm install
npm run setup
read -p "Setup complete. Press Enter to close..."