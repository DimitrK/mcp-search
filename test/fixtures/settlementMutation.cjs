// Jest transformer for one isolated counterfactual. No source file is modified.
const { execFileSync } = require('node:child_process');
const { relative } = require('node:path');
const ts = require('typescript');

module.exports = {
  process(source, path, { transformerConfig: { baseline, edits } }) {
    if (baseline)
      source = execFileSync('git', ['show', baseline + ':' + relative(process.cwd(), path)], {
        encoding: 'utf8',
      });
    for (const [from, to] of edits) {
      if (source.split(from).length !== 2)
        throw Error('Expected exactly one mutation site for ' + from);
      source = source.replace(from, () => to);
    }
    const { outputText } = ts.transpileModule(source, {
      fileName: path,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true,
      },
    });
    return { code: outputText };
  },
};
