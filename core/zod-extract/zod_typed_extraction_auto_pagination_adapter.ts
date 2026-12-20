import {
  F53_DEFAULT_MAX_ITEMS,
  F53_DEFAULT_MAX_PAGES,
  F53_DEFAULT_SCHEMA_VALIDITY_TARGET,
  type CreateExtractionRequest,
  type ExtractionExecutionResult,
  type ExtractionFieldType,
  type ItemValidationIssue,
} from "./zod_typed_extraction_auto_pagination_schema.ts";

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const SSN_PATTERN = /\b\d{3}-\d{2}-\d{4}\b/g;
const CARD_PATTERN = /\b(?:\d[ -]*?){13,19}\b/g;

export interface RedactionOutcome<T> {
  value: T;
  redactions: number;
}

function redactString(raw: string): RedactionOutcome<string> {
  let redactions = 0;
  let current = raw;

  current = current.replace(EMAIL_PATTERN, () => {
    redactions += 1;
    return "[REDACTED_EMAIL]";
  });

  current = current.replace(SSN_PATTERN, () => {
    redactions += 1;
    return "[REDACTED_SSN]";
  });

  current = current.replace(CARD_PATTERN, (match) => {
    const digitsOnly = match.replace(/[^0-9]/g, "");
    if (digitsOnly.length < 13 || digitsOnly.length > 19) {
      return match;
    }
    redactions += 1;
    return "[REDACTED_CARD]";
  });

  return { value: current, redactions };
}

export function redactPiiValue(input: unknown): RedactionOutcome<unknown> {
  if (typeof input === "string") {
    return redactString(input);
  }
  if (Array.isArray(input)) {
    let total = 0;
    const mapped = input.map((entry) => {
      const outcome = redactPiiValue(entry);
      total += outcome.redactions;
      return outcome.value;
    });
    return { value: mapped, redactions: total };
  }
  if (input !== null && typeof input === "object") {
    let total = 0;
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(input)) {
      const outcome = redactPiiValue(val);
      total += outcome.redactions;
      out[key] = outcome.value;
    }
    return { value: out, redactions: total };
  }
  return { value: input, redactions: 0 };
}

function matchesFieldType(value: unknown, expectedType: ExtractionFieldType): boolean {
  switch (expectedType) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
  }
}

export function validateItemAgainstSchema(
  item: Record<string, unknown>,
  requiredFields: readonly string[],
  fieldTypes: Readonly<Record<string, ExtractionFieldType>>,
): string[] {
  const reasons: string[] = [];

  for (const field of requiredFields) {
    if (!Object.prototype.hasOwnProperty.call(item, field)) {
      reasons.push(`missing_required_field:${field}`);
      continue;
    }
    const val = item[field];
    if (val === undefined || val === null || val === "") {
      reasons.push(`empty_required_field:${field}`);
    }
  }

  for (const [field, expectedType] of Object.entries(fieldTypes)) {
    if (!Object.prototype.hasOwnProperty.call(item, field)) {
      continue;
    }
    const val = item[field];
    if (val === undefined || val === null) {
      continue;
    }
    if (!matchesFieldType(val, expectedType)) {
      reasons.push(`invalid_type:${field}:expected_${expectedType}`);
    }
  }

  return reasons;
}

export function executeAutoPaginationExtraction(
  input: CreateExtractionRequest,
  degradedFallbackUsed = false,
): ExtractionExecutionResult {
  const maxItems = input.maxItems ?? F53_DEFAULT_MAX_ITEMS;
  const maxPages = input.maxPages ?? F53_DEFAULT_MAX_PAGES;
  const shouldRedactPii = input.redactPii !== false;
  const schemaValidityTarget = input.schemaValidityTarget ?? F53_DEFAULT_SCHEMA_VALIDITY_TARGET;
  const fieldTypes: Readonly<Record<string, ExtractionFieldType>> = input.fieldTypes
    ? input.fieldTypes
    : {};

  let pagesFetched = 0;
  let validItemsCount = 0;
  let invalidItemsCount = 0;
  let piiRedactionsCount = 0;
  let maxItemGuardTriggered = false;
  let maxPageGuardTriggered = false;

  const extractedItems: Array<Record<string, unknown>> = [];
  const validationIssues: ItemValidationIssue[] = [];

  for (const page of input.pages) {
    if (pagesFetched >= maxPages) {
      maxPageGuardTriggered = true;
      break;
    }
    pagesFetched += 1;

    for (let idx = 0; idx < page.items.length; idx += 1) {
      if (extractedItems.length >= maxItems) {
        maxItemGuardTriggered = true;
        break;
      }

      const rawItem = page.items[idx];
      let processedItem: Record<string, unknown> = rawItem;

      if (shouldRedactPii) {
        const redacted = redactPiiValue(rawItem);
        processedItem = redacted.value as Record<string, unknown>;
        piiRedactionsCount += redacted.redactions;
      }

      const reasons = validateItemAgainstSchema(processedItem, input.requiredFields, fieldTypes);
      if (reasons.length === 0) {
        validItemsCount += 1;
      } else {
        invalidItemsCount += 1;
        if (validationIssues.length < 50) {
          validationIssues.push({
            pageNumber: page.pageNumber,
            itemIndex: idx,
            reasons,
          });
        }
      }

      extractedItems.push(processedItem);
    }

    if (maxItemGuardTriggered) {
      break;
    }
  }

  const totalItems = extractedItems.length;
  const schemaValidityRatio =
    totalItems === 0 ? 1 : Number((validItemsCount / totalItems).toFixed(4));
  const meetsValidityTarget = schemaValidityRatio >= schemaValidityTarget;

  return {
    pagesFetched,
    itemsExtracted: totalItems,
    validItemsCount,
    invalidItemsCount,
    schemaValidityRatio,
    schemaValidityTarget,
    meetsValidityTarget,
    piiRedactionsCount,
    maxItemGuardTriggered,
    maxPageGuardTriggered,
    degradedFallbackUsed,
    validationIssues,
    extractedItems,
  };
}
