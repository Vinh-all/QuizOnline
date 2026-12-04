const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const secret = process.env.JWT_SECRET;
if (typeof secret !== 'string' || secret.trim().length === 0) {
  throw new Error('JWT_SECRET is required and must be a non-blank value.');
}

// Validate whitespace without changing the configured signing key.
module.exports = { secret };
