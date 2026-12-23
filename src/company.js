// Adapted from jgraph/drawio-desktop v33.0.6 src/main/company-storage.js (GPL-3.0).
// The native loader has already filtered the editor keys.
;(() => {
if (window.desktopCli || !window.editorPolicy) return
const RECORD_KEY = '.configuration-company';

function isPlainObject(value)
{
	return value != null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj, key)
{
	return Object.prototype.hasOwnProperty.call(obj, key);
}

// JSON with sorted keys, so values compare without the order of their keys
function canonical(value)
{
	if (Array.isArray(value))
	{
		return '[' + value.map(canonical).join(',') + ']';
	}
	else if (isPlainObject(value))
	{
		return '{' + Object.keys(value).sort().map((key) =>
			JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
	}

	return JSON.stringify(value);
}

function isEqual(a, b)
{
	return canonical(a) === canonical(b);
}

function clone(value)
{
	return JSON.parse(JSON.stringify(value));
}

function parseObject(text)
{
	if (typeof text !== 'string')
	{
		return null;
	}

	try
	{
		const value = JSON.parse(text);

		return isPlainObject(value) ? value : undefined;
	}
	catch (e)
	{
		return undefined;
	}
}

function stringList(value)
{
	return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
}

function union(a, b)
{
	return Array.from(new Set([...a, ...b]));
}

function parseRecord(text)
{
	const value = parseObject(text);
	const record = {applied: {}, overridden: {}, enforced: [], libraries: [], added: []};

	if (value != null)
	{
		for (const key of ['applied', 'overridden'])
		{
			if (isPlainObject(value[key]))
			{
				for (const name of Object.keys(value[key]))
				{
					if (name !== '__proto__')
					{
						record[key][name] = value[key][name];
					}
				}
			}
		}

		record.enforced = stringList(value.enforced);
		record.libraries = stringList(value.libraries);
		record.added = stringList(value.added);
	}

	return record;
}

// Writes the company values into config (the user's configuration, changed in
// place) and returns the new applied and overridden maps and enforced keys.
// isDecided(key) is false where a source that could not be read may decide it.
function mergeConfiguration(config, company, record, isDecided)
{
	const applied = {};
	const overridden = {};
	const enforced = [];
	const keys = new Set([...Object.keys(company.defaults), ...Object.keys(company.enforced),
		...Object.keys(record.applied), ...Object.keys(record.overridden)]);

	for (const key of keys)
	{
		if (key === '__proto__')
		{
			continue;
		}

		const has = hasOwn(config, key);
		const ours = has && hasOwn(record.applied, key) && isEqual(config[key], record.applied[key]);
		const kept = !isDecided(key) && (hasOwn(record.applied, key) || hasOwn(record.overridden, key));
		const enforce = kept ? record.enforced.includes(key) && hasOwn(record.applied, key) :
			hasOwn(company.enforced, key);

		if (enforce)
		{
			const value = kept ? record.applied[key] : company.enforced[key];

			if (has && !ours)
			{
				overridden[key] = config[key];
			}
			else if (hasOwn(record.overridden, key))
			{
				overridden[key] = record.overridden[key];
			}

			config[key] = clone(value);
			applied[key] = clone(value);
			enforced.push(key);
		}
		else if (kept)
		{
			// Maybe decided by a source that could not be read
			if (hasOwn(record.applied, key))
			{
				applied[key] = record.applied[key];
			}

			if (hasOwn(record.overridden, key))
			{
				overridden[key] = record.overridden[key];
			}
		}
		else
		{
			if (ours)
			{
				delete config[key];
			}

			if (!hasOwn(config, key))
			{
				if (hasOwn(record.overridden, key))
				{
					config[key] = record.overridden[key];
				}
				else if (hasOwn(company.defaults, key))
				{
					config[key] = clone(company.defaults[key]);
					applied[key] = clone(company.defaults[key]);
				}
			}
		}
	}

	return {applied, overridden, enforced};
}

function getCompanyLibraries(company)
{
	if (hasOwn(company.enforced, 'defaultCustomLibraries'))
	{
		return {libraries: stringList(company.enforced.defaultCustomLibraries), enforced: true};
	}

	return {libraries: stringList(company.defaults.defaultCustomLibraries), enforced: false};
}

// Opens and closes company libraries ({libraries, enforced}) in the user's
// settings (.drawio-config), changed in place. Returns the libraries this code
// opened that are still open. Closes none if incomplete.
function syncLibraries(settings, {libraries, enforced}, record, incomplete)
{
	const open = settings.customLibraries;
	const added = new Set(record.added.filter((id) => (incomplete || libraries.includes(id)) &&
		open.includes(id)));

	for (const id of record.added)
	{
		const index = open.indexOf(id);

		if (!incomplete && !libraries.includes(id) && index >= 0)
		{
			open.splice(index, 1);
		}
	}

	for (const id of libraries)
	{
		if ((enforced || !record.libraries.includes(id)) && !open.includes(id))
		{
			open.push(id);
			added.add(id);
		}
	}

	return Array.from(added);
}

// strings is {configuration, record, settings}, the localStorage items
// .configuration, .configuration-company and .drawio-config (null if not
// there). company is {defaults, enforced} with the editor's keys only,
// incomplete if a source could not be read, then decided lists the keys that
// the sources above every such source name (all that company names if not
// given). Returns the items to write, and invalidConfiguration if
// .configuration is not a JSON object, which is then left as it is.
function applyCompanyConfiguration(strings, company, {incomplete = false, decided = null} = {})
{
	const result = {configuration: undefined, record: undefined, settings: undefined,
		invalidConfiguration: false};
	const record = parseRecord(strings.record);
	const newRecord = {version: 1, applied: record.applied, overridden: record.overridden,
		enforced: record.enforced, libraries: record.libraries, added: record.added};
	const named = new Set(Array.isArray(decided) ? decided :
		[...Object.keys(company.defaults), ...Object.keys(company.enforced)]);
	const isDecided = (key) => !incomplete || named.has(key);
	let config = parseObject(strings.configuration);

	if (config === undefined)
	{
		result.invalidConfiguration = true;
	}
	else
	{
		config = config || {};
		const before = canonical(config);
		const merged = mergeConfiguration(config, company, record, isDecided);
		newRecord.applied = merged.applied;
		newRecord.overridden = merged.overridden;
		newRecord.enforced = merged.enforced;

		// Left empty by the company values it had, as if never written
		if (canonical(config) !== before)
		{
			result.configuration = (Object.keys(config).length > 0) ? JSON.stringify(config) : null;
		}
	}

	// The libraries stay as earlier starts left them where a source that
	// could not be read may decide them
	const libraryLayer = (!isDecided('defaultCustomLibraries') &&
		(record.libraries.length > 0 || record.added.length > 0)) ?
		{libraries: [], enforced: false} : getCompanyLibraries(company);
	const companyLibraries = libraryLayer.libraries;
	const settings = parseObject(strings.settings);
	newRecord.libraries = incomplete ? union(record.libraries, companyLibraries) : companyLibraries;

	if (settings != null && Array.isArray(settings.customLibraries))
	{
		const before = canonical(settings.customLibraries);
		newRecord.added = syncLibraries(settings, libraryLayer, record, incomplete);

		if (canonical(settings.customLibraries) !== before)
		{
			result.settings = JSON.stringify(settings);
		}
	}
	else if ((settings === null || (settings != null && settings.customLibraries == null)) &&
		config != null)
	{
		// The web app fills in the libraries of the configuration
		// (Editor.defaultCustomLibraries, mxSettings.parse)
		const configured = stringList(config.defaultCustomLibraries);
		newRecord.added = companyLibraries.filter((id) => configured.includes(id));

		if (incomplete)
		{
			newRecord.added = union(record.added, newRecord.added);
		}
	}
	else
	{
		newRecord.added = incomplete ? record.added : [];
	}

	const empty = Object.keys(newRecord.applied).length == 0 &&
		Object.keys(newRecord.overridden).length == 0 &&
		newRecord.libraries.length == 0 && newRecord.added.length == 0;
	const text = empty ? null : JSON.stringify(newRecord);

	if (text !== strings.record && !(text == null && strings.record == null))
	{
		result.record = text;
	}

	return result;
}

const keys = {configuration:'.configuration', record:RECORD_KEY, settings:'.drawio-config'}
try {
  const company = window.editorPolicy
  const strings = Object.fromEntries(Object.entries(keys).map(([name,key]) => [name,localStorage.getItem(key)]))
  if (!strings.record && !Object.keys(company.defaults).length && !Object.keys(company.enforced).length) return
  const result = applyCompanyConfiguration(strings,company,company)
  if (result.invalidConfiguration) console.warn('Invalid local editor configuration')
  for (const [name,key] of Object.entries(keys)) {
    if (result[name] === null) localStorage.removeItem(key)
    else if (result[name] !== undefined) localStorage.setItem(key,result[name])
  }
} catch (error) {
  console.warn('Cannot apply editor policy',error)
}
})()
