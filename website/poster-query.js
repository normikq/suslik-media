"use strict";

const { parseMediaName } = require("./src/services/title-parser");

function posterQueryVariants(query) {
  const { queries } = parseMediaName(query);
  const primary = queries[0] || query;
  const variants = [query, ...queries, primary.replace(/[-–_:]+/g, " ").replace(/\s+/g, " ").trim()];
  if (/\p{L}-\p{L}/u.test(primary)) {
    variants.push(primary.replace(/(\p{L})-(?=\p{L})/gu, "$1·"), primary.replace(/(\p{L})-(?=\p{L})/gu, "$1"));
  }
  return [...new Set(variants.filter(Boolean))].slice(0, 5);
}

module.exports = { posterQueryVariants };
