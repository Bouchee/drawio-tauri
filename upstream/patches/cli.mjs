import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {section} from './helpers.mjs'

export function cliRules({args,mainProcess}) {
  // Evaluate only the verified standalone option declarations. Never execute the main process.
  const definitions = section(args,'export const validFormatRegExp','const SHORT_MAP')
  const {validFormatRegExp,OPTION_DEFS} = runInNewContext(
    definitions.replace(/^export /gm,'')+'\n;({validFormatRegExp,OPTION_DEFS})')
  const options = Array.from(OPTION_DEFS).filter(opt => !opt.helpOnly)
  assert.deepEqual(options.filter(opt => opt.svgExportArg).map(opt => [opt.long,opt.svgExportArg]),
    [['--optimize-svg','optimizeSvg']], 'Review SVG-only option handling')
  assert.equal(validFormatRegExp.flags,'')
  assert.match(validFormatRegExp.source,/^\^\([a-z]+(?:\|[a-z]+)*\)\$$/)
  const formats = validFormatRegExp.source.slice(2,-2).split('|')
  const pages = mainProcess.match(/allPages: \((format == '[a-z]+'(?: \|\|\s*format == '[a-z]+')*)\) && options\.allPages,/)
  assert(pages,'Review all-pages export formats')
  const allPages = Array.from(pages[1].matchAll(/'([a-z]+)'/g),m=>m[1])
  const rules = (name,values) => 'const '+name+': [&str; '+values.length+'] = '+JSON.stringify(values)+';\n'
  const rows = options.map(opt => {
    assert.match(opt.long,/^--[a-z0-9-]+$/)
    if (opt.short) assert.match(opt.short,/^-[a-zA-Z]$/)
    const values = [opt.long.slice(2),opt.short?.slice(1) ?? '',!!opt.takesValue,String(opt.default ?? '')]
    return '    ('+values.map(v=>JSON.stringify(v)).join(', ')+'),'
  })
  return rules('FORMATS',formats)+rules('ALL_PAGE_FORMATS',allPages)+
    '#[cfg(test)]\nconst UPSTREAM_OPTIONS: &[(&str, &str, bool, &str)] = &[\n'+rows.join('\n')+'\n];\n'
}
