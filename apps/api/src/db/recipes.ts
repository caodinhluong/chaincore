// Recipe lines and prices count from a month on, until a newer one. 0 means taken out, or not sold.
const latest = (table: string, key: string, value: string) => `
  SELECT DISTINCT ON (${key}) ${key}, ${value}, effective_from
  FROM ${table} WHERE effective_from <= $1
  ORDER BY ${key}, effective_from DESC`;

/** What applies in the month $1. */
export const RECIPES_IN_MONTH_SQL = latest('bom_recipes', 'menu_item_id, ingredient_id', 'qty_per_unit');
export const PRICES_IN_MONTH_SQL = latest('menu_item_prices', 'menu_item_id', 'retail_price_vnd');

/** Ingredients of items that are sold in the month $1 or are planned to be sold later, now or in a planned recipe. */
export const INGREDIENTS_IN_USE_SQL = `
  SELECT DISTINCT m.id AS menu_item_id, m.code AS menu_code, r.ingredient_id, i.code AS ingredient_code, i.active
  FROM (
    (${RECIPES_IN_MONTH_SQL})
    UNION ALL
    SELECT menu_item_id, ingredient_id, qty_per_unit, effective_from FROM bom_recipes WHERE effective_from > $1
  ) r
  JOIN (
    (${PRICES_IN_MONTH_SQL})
    UNION ALL
    SELECT menu_item_id, retail_price_vnd, effective_from FROM menu_item_prices WHERE effective_from > $1
  ) p ON p.menu_item_id = r.menu_item_id AND p.retail_price_vnd > 0
  JOIN menu_items m ON m.id = r.menu_item_id
  JOIN ingredients i ON i.id = r.ingredient_id
  WHERE r.qty_per_unit > 0`;
