import { lex, LexError, type Token } from './lexer.js';
import type { DbType } from './types.js';

export type Verdict = { ok: true } | { ok: false; reason: string };
export interface GuardContext {
  type: DbType;
  database: string;
  /** Every other database the login can see on the same server. */
  otherDatabases: string[];
}

const set = (words: string) => new Set(words.trim().split(/\s+/));

/**
 * Words that may not appear unquoted anywhere. SQL Server needs no semicolon between
 * statements, and Postgres can write inside a WITH, so checking the first word is not enough.
 */
const FORBIDDEN = set(`
  insert update delete merge replace_into truncate into create alter drop rename grant revoke deny
  exec execute call do copy load handler lock unlock vacuum analyze cluster reindex refresh listen notify
  begin commit rollback savepoint save start prepare deallocate declare set reset use kill shutdown
  backup restore dbcc bulk waitfor print raiserror throw goto while break continue return receive send
  reconfigure checkpoint enable disable open close readtext writetext updatetext setuser revert
  openquery openrowset opendatasource openxml outfile dumpfile procedure
  updlock xlock tablockx tablock holdlock paglock rowlock serializable repeatableread readcommittedlock`);

/** Can be followed by "(" without being a function call. */
const BEFORE_PAREN = set(`
  select from where and or not in as on using exists any all some by having when then else case values over filter
  within union except intersect lateral distinct between like ilike is limit offset top join apply group order partition
  with materialized recursive array row rows if end nolock index force ignore key for sets rollup cube
  char varchar nchar nvarchar character varying binary varbinary decimal numeric float time timestamp timestamptz
  datetime datetime2 datetimeoffset bit signed unsigned interval`);

const FUNCTIONS = set(`
  count sum avg min max stddev stddev_pop stddev_samp stdev stdevp variance var_pop var_samp var varp
  coalesce nullif ifnull isnull nvl greatest least iif choose cast convert try_cast try_convert parse try_parse
  abs ceil ceiling floor round trunc mod power pow sqrt exp ln log log10 log2 sign pi degrees radians sin cos tan asin acos atan atan2 truncate
  lower upper length len char_length character_length octet_length datalength bit_length trim ltrim rtrim btrim lpad rpad
  left right substring substr substring_index position strpos instr locate charindex patindex replace reverse concat concat_ws
  split_part string_to_array array_to_string regexp_replace regexp_matches regexp_match regexp_like regexp_substr regexp_count translate initcap
  ascii chr char nchar unicode hex unhex to_hex md5 sha1 sha2 stuff space quotename format to_char to_date to_number to_timestamp str
  now curdate curtime current_date current_time current_timestamp localtime localtimestamp utc_date utc_time utc_timestamp sysdate getdate getutcdate sysdatetime sysutcdatetime sysdatetimeoffset
  date time timestamp year quarter month week day hour minute second dayofweek dayofmonth dayofyear dayname monthname weekday weekofyear last_day eomonth
  date_add date_sub adddate subdate addtime subtime datediff datediff_big dateadd datepart datename timediff timestampdiff timestampadd date_format str_to_date time_format
  from_unixtime unix_timestamp from_days to_days makedate maketime date_trunc date_part date_bin age extract make_date make_time make_timestamp make_interval datefromparts datetimefromparts datetrunc convert_tz switchoffset todatetimeoffset isdate isnumeric
  row_number rank dense_rank percent_rank cume_dist ntile lag lead first_value last_value nth_value percentile_cont percentile_disc mode
  group_concat string_agg array_agg json_agg jsonb_agg json_object_agg jsonb_object_agg json_arrayagg json_objectagg bool_and bool_or every bit_and bit_or bit_xor any_value grouping approx_count_distinct count_big checksum_agg
  json_extract json_unquote json_value json_query json_contains json_contains_path json_length json_keys json_type json_valid json_search json_object json_array isjson openjson json_table
  json_build_object jsonb_build_object json_build_array jsonb_build_array json_array_elements jsonb_array_elements json_array_elements_text jsonb_array_elements_text json_array_length jsonb_array_length json_each jsonb_each json_each_text jsonb_each_text json_object_keys jsonb_object_keys json_extract_path json_extract_path_text jsonb_extract_path jsonb_extract_path_text json_typeof jsonb_typeof jsonb_path_query jsonb_path_exists to_json to_jsonb row_to_json jsonb_pretty jsonb_strip_nulls
  unnest array_length cardinality array_position array_remove array_cat array_append generate_series generate_subscripts string_split width_bucket
  database schema version db_name schema_name object_name uuid_to_bin bin_to_uuid inet_ntoa inet_aton field elt find_in_set strcmp bit_count crc32 conv bin oct`);

const no = (reason: string): Verdict => ({ ok: false, reason });

/** Accepts exactly one SELECT that reads this database. Anything it isn't sure about is refused. */
export function checkClaudeQuery(sql: string, ctx: GuardContext): Verdict {
  let tokens: Token[];
  try {
    tokens = lex(sql, ctx.type);
  } catch (e) {
    if (e instanceof LexError) return no(`The query can't be checked. ${e.message}`);
    throw e;
  }
  while (isSymbol(tokens.at(-1), ';')) tokens.pop();
  if (!tokens.length) return no('The query is empty.');
  if (tokens.some((t) => isSymbol(t, ';'))) return no('Only one statement can run at a time.');

  const first = tokens[0]!;
  if (first.kind !== 'word' || !['select', 'with'].includes(first.text.toLowerCase())) return no('Only SELECT queries are allowed.');

  const others = new Set(ctx.otherDatabases.map((d) => d.toLowerCase()).filter((d) => d !== ctx.database.toLowerCase()));

  for (const [i, t] of tokens.entries()) {
    const next = tokens[i + 1];
    const prev = tokens[i - 1];
    if (isSymbol(t, ':=')) return no('Setting variables is not allowed.');
    if (t.kind !== 'word' && t.kind !== 'quoted') continue;
    const name = t.text.toLowerCase();
    const call = isSymbol(next, '(');
    const afterDot = isSymbol(prev, '.');

    if (t.kind === 'word') {
      // MySQL and Postgres have a harmless truncate() / similar only as calls that the list below allows.
      if (FORBIDDEN.has(name) && !(call && FUNCTIONS.has(name))) {
        return no(`"${t.text}" is not allowed in a read-only query. If it is a column or table name, put it in quotes.`);
      }
      const follow = next?.kind === 'word' ? next.text.toLowerCase() : '';
      if (name === 'for' && ['update', 'share', 'no', 'key'].includes(follow)) return no('Locking rows is not allowed.');
      if (name === 'next' && follow === 'value') return no('Using a sequence is not allowed.');
      if (name === 'fetch' && !['row', 'rows'].includes(prev?.kind === 'word' ? prev.text.toLowerCase() : '') && !['first', 'next'].includes(follow)) return no('"FETCH" is only allowed for paging.');
    }

    if (call) {
      if (afterDot) return no(`Calling "${t.text}" through a schema is not allowed.`);
      const structural = t.kind === 'word' && BEFORE_PAREN.has(name);
      if (!structural && !FUNCTIONS.has(name)) return no(`The function "${t.text}" is not on the allowed list.`);
    }

    if (isSymbol(next, '.') && !afterDot) {
      let parts = 1;
      for (let j = i + 1; isSymbol(tokens[j], '.'); parts++) j += isSymbol(tokens[j + 1], '.') ? 1 : 2;
      if (parts > 4 || (parts === 4 && ctx.type === 'mssql' && !isColumnOf(tokens, i, ctx.database))) return no('Reading from another server is not allowed.');
      if (others.has(name)) return no(`Only the "${ctx.database}" database can be read here.`);
      if (ctx.type === 'mssql' && name === 'sys') return no('System tables are not readable. Use the list and describe tools.');
    }
    if (ctx.type === 'postgres' && !call && (name.startsWith('pg_') || name === 'information_schema')) {
      return no('System tables are not readable. Use the list and describe tools.');
    }
    if (ctx.type !== 'postgres' && name === 'information_schema') return no('System tables are not readable. Use the list and describe tools.');
  }
  return { ok: true };
}

/** For your own queries on a read-only connection: any single read, with no limits on functions or tables. */
export function checkRead(sql: string, type: DbType): Verdict {
  let tokens: Token[];
  try { tokens = lex(sql, type); } catch (e) { return no(`The query can't be checked. ${(e as Error).message}`); }
  while (isSymbol(tokens.at(-1), ';')) tokens.pop();
  if (!tokens.length) return no('The query is empty.');
  if (tokens.some((t) => isSymbol(t, ';'))) return no('Run one statement at a time.');
  const first = tokens[0]!.kind === 'word' ? tokens[0]!.text.toLowerCase() : '';
  if (!['select', 'with', 'show', 'explain', 'describe', 'desc', 'table', 'values'].includes(first)) return no('This connection is read-only.');
  for (const [i, t] of tokens.entries()) {
    if (t.kind !== 'word') continue;
    const name = t.text.toLowerCase();
    if (first === 'show' && name !== 'into') continue;
    if (FORBIDDEN.has(name) && !(isSymbol(tokens[i + 1], '(') && FUNCTIONS.has(name))) return no(`This connection is read-only, and "${t.text}" isn't allowed in a read. If it is a name, put it in quotes.`);
  }
  return { ok: true };
}

function isSymbol(t: Token | undefined, text: string): boolean {
  return t?.kind === 'symbol' && t.text === text;
}

/** database.schema.table.column is four parts too, and stays on this server. */
function isColumnOf(tokens: Token[], i: number, database: string): boolean {
  return tokens[i]!.text.toLowerCase() === database.toLowerCase();
}
