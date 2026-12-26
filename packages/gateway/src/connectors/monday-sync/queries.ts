/** The GraphQL documents of the monday.com sync. Every value goes in a variable. */

export const ME_QUERY = "query { me { id account { slug } } }";

export const USAGE_QUERY = "query { platform_api { daily_limit { total consumption } } }";

const BOARD_ROW = "id name type hierarchy_type columns { id title type archived settings }";

/** Only classic boards come back unless both hierarchies are named. */
export const BOARD_LIST_QUERY = `
  query ($limit: Int!, $page: Int!) {
    boards(limit: $limit, page: $page, state: active, hierarchy_types: [classic, multi_level]) {
      ${BOARD_ROW}
    }
  }
`;

/** Boards by id: how a subitem board the list does not show is read. */
export const BOARDS_BY_ID_QUERY = `
  query ($ids: [ID!], $limit: Int!) {
    boards(ids: $ids, limit: $limit) { ${BOARD_ROW} }
  }
`;

/**
 * `column_values` asks only for the columns chosen on the boards of that call.
 * `CALCULATED` brings the rollup columns of multi-level boards.
 */
const ITEM_ROW = `
  id name url created_at updated_at group { title } parent_item { id }
  creator { id name email }
  subitems { id board { id } }
  column_values(ids: $columnIds, capabilities: [CALCULATED]) @include(if: $withColumns) {
    id type text value
    ... on StatusValue { label_id: index label is_done updated_at }
    ... on BatteryValue { battery_value { key count } }
    ... on PeopleValue { persons_and_teams { id kind } }
  }
  updates(limit: 5) { text_body }
`;

function itemsQuery(scope: string): string {
  return `
  query ($ids: [ID!], $boards: Int!, $limit: Int!, $columnIds: [String!], $withColumns: Boolean!) {
    boards(ids: $ids, limit: $boards) {
      id
      items_page(
        limit: $limit${scope}
        query_params: { order_by: [{ column_id: "__last_updated__", direction: desc }] }
      ) { cursor items { ${ITEM_ROW} } }
    }
  }
`;
}

/**
 * One board from a change on: the `$resume` rule stands in for a page position that expired.
 */
function resumeQuery(scope: string): string {
  return `
  query ($ids: [ID!], $boards: Int!, $limit: Int!, $columnIds: [String!], $withColumns: Boolean!, $resume: ItemsQuery) {
    boards(ids: $ids, limit: $boards) {
      id
      items_page(limit: $limit${scope}, query_params: $resume) { cursor items { ${ITEM_ROW} } }
    }
  }
`;
}

export const RESUME_QUERY = resumeQuery("");
export const MULTI_LEVEL_RESUME_QUERY = resumeQuery(', hierarchy_scope_config: "allItems"');

export const ITEMS_QUERY = itemsQuery("");
/** A multi-level board gives its subitems only when asked for all items. */
export const MULTI_LEVEL_ITEMS_QUERY = itemsQuery(', hierarchy_scope_config: "allItems"');

function mineQuery(scope: string): string {
  return `
  query ($ids: [ID!], $boards: Int!, $limit: Int!, $columnIds: [String!], $withColumns: Boolean!, $mine: ItemsQuery) {
    boards(ids: $ids, limit: $boards) {
      id
      items_page(limit: $limit${scope}, query_params: $mine) { cursor items { ${ITEM_ROW} } }
    }
  }
`;
}

/** The items of these boards whose owner column holds the token's user (the `$mine` rule). */
export const MINE_QUERY = mineQuery("");
export const MULTI_LEVEL_MINE_QUERY = mineQuery(', hierarchy_scope_config: "allItems"');

/**
 * One item by its id, for an address the user opens. The board's columns come with it, so the
 * same choice as a sync's can be made; `types` keeps the values to the kinds a sync reads.
 */
export const ITEM_BY_ID_QUERY = `
  query ($ids: [ID!]) {
    items(ids: $ids) {
      state board { ${BOARD_ROW} }
      id name url created_at updated_at group { title } parent_item { id }
      creator { id name email }
      column_values(types: [status, people, date, timeline, long_text], capabilities: [CALCULATED]) {
        id type text value
        ... on StatusValue { label_id: index label is_done updated_at }
        ... on BatteryValue { battery_value { key count } }
        ... on PeopleValue { persons_and_teams { id kind } }
      }
      updates(limit: 5) { text_body }
    }
  }
`;

export const NEXT_ITEMS_QUERY = `
  query ($cursor: String!, $limit: Int!, $columnIds: [String!], $withColumns: Boolean!) {
    next_items_page(cursor: $cursor, limit: $limit) { cursor items { ${ITEM_ROW} } }
  }
`;
