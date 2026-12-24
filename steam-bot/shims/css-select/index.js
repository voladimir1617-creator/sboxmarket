const css = require('css-select-v7');
module.exports = (query, elems, options) => css.selectAll(query, elems, options);
module.exports.is = css.is;
module.exports.selectAll = css.selectAll;
module.exports.selectOne = css.selectOne;
module.exports.compile = css.compile;
