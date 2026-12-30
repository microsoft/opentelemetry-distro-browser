import { readFileSync } from "node:fs";

const template = new URL("../docs/browser-web-vitals.workbook.json", import.meta.url);
const schema =
  "https://raw.githubusercontent.com/microsoft/Application-Insights-Workbooks/master/schema/workbook.json";
const contentFields = new Map([
  [1, "json"],
  [
    3,
    "version query size queryType resourceType visualization timeContextFromParameter tileSettings title noDataMessage textSettings exportFieldName exportParameterName exportDefaultValue chartSettings",
  ],
  [9, "version style parameters"],
  [11, "version style links"],
  [12, "version groupType loadType items exportParameters"],
]);
const visualizations = new Set(["tiles", "card", "timechart", "barchart", "table"]);
const presentationFields = {
  tileSettings:
    "titleContent subtitleContent rightContent secondaryContent showBorder size columnMatch formatter leftContent sortCriteriaField sortOrderField tooltipFormat tooltip formatOptions thresholdsOptions thresholdsGrid operator thresholdValue representation text numberFormat unit options style useGrouping maximumFractionDigits",
  chartSettings:
    "xAxis yAxis xSettings ySettings seriesLabelSettings showLegend showMetrics label min seriesName color max",
  textSettings: "style",
};

function requireCondition(condition, path, message) {
  if (!condition) throw new Error(`${path}: ${message}`);
}

function fields(value, allowed, path) {
  requireCondition(
    value && typeof value === "object" && !Array.isArray(value),
    path,
    "Expected an object",
  );
  const keys = allowed.split(" ");
  for (const [index, key] of Object.keys(value).entries()) {
    requireCondition(keys.includes(key), path, `Unexpected field at property ${index + 1}`);
  }
}

function visitList(value, path, visit) {
  requireCondition(Array.isArray(value) && value.length > 0, path, "Expected a nonempty array");
  value.forEach((entry, index) => visit(entry, `${path}[${index}]`));
}

function checkPresentation(value, allowed, path) {
  if (Array.isArray(value)) {
    value.forEach((child, index) => checkPresentation(child, allowed, `${path}[${index}]`));
  } else if (value && typeof value === "object") {
    fields(value, allowed, path);
    for (const [key, child] of Object.entries(value)) {
      if (key === "formatter") {
        requireCondition([1, 12, 18].includes(child), path, "Unexpected formatter");
      }
      checkPresentation(child, allowed, `${path}.${key}`);
    }
  }
}

function checkStrings(value, path) {
  if (typeof value === "string") {
    requireCondition(!/[\p{Cf}\u2028\u2029]/u.test(value), path, "Invisible formatting character");
  } else if (value && typeof value === "object") {
    Object.entries(value).forEach(([key, child], index) => {
      const property = `${path}[${index}]`;
      checkStrings(key, property);
      checkStrings(child, property);
    });
  }
}

function checkItem(item, path) {
  fields(item, "type name content conditionalVisibility customWidth", path);
  if (Object.hasOwn(item, "conditionalVisibility")) {
    const rule = item.conditionalVisibility;
    const rulePath = `${path}.conditionalVisibility`;
    fields(rule, "parameterName comparison value", rulePath);
    requireCondition(
      typeof rule.parameterName === "string" &&
        rule.parameterName.trim().length > 0 &&
        ["isEqualTo", "isNotEqualTo"].includes(rule.comparison) &&
        typeof rule.value === "string",
      rulePath,
      "Invalid conditional visibility rule",
    );
  }
  const allowed = contentFields.get(item.type);
  requireCondition(allowed, path, "Unsupported workbook item type");
  const { content } = item;
  fields(content, allowed, `${path}.content`);

  if (item.type === 12) {
    visitList(content.items, `${path}.items`, checkItem);
  } else if (item.type === 11) {
    visitList(content.links, `${path}.links`, (link, linkPath) => {
      fields(link, "cellValue linkTarget subTarget linkLabel postText style icon id", linkPath);
      requireCondition(
        link.linkTarget === "parameter",
        linkPath,
        "Only internal parameter links are allowed",
      );
    });
  } else if (item.type === 9) {
    visitList(content.parameters, `${path}.parameters`, (parameter, parameterPath) => {
      fields(
        parameter,
        "id version name type defaultValue value label description isRequired multiSelect typeSettings jsonData isGlobal isHiddenWhenLocked",
        parameterPath,
      );
      requireCondition(
        [1, 2, 4].includes(parameter.type),
        parameterPath,
        "Unexpected parameter type",
      );
      if (parameter.typeSettings !== undefined) {
        fields(
          parameter.typeSettings,
          "showDefault selectableValues allowCustom",
          `${parameterPath}.typeSettings`,
        );
      }
      if (parameter.jsonData !== undefined) {
        requireCondition(
          typeof parameter.jsonData === "string",
          parameterPath,
          "Expected JSON text",
        );
        const choices = JSON.parse(parameter.jsonData);
        checkStrings(choices, parameterPath);
        visitList(choices, `${parameterPath}.choices`, (choice, choicePath) => {
          fields(choice, "value label", choicePath);
          requireCondition(
            typeof choice.value === "string" && typeof choice.label === "string",
            choicePath,
            "Expected plain-text choice",
          );
        });
      }
    });
  } else if (item.type === 3) {
    requireCondition(
      content.queryType === 0 && content.resourceType === "microsoft.insights/components",
      path,
      "Only Application Insights Logs queries are allowed",
    );
    requireCondition(visualizations.has(content.visualization), path, "Unexpected visualization");
    requireCondition(
      typeof content.query === "string" && content.query.trim().length > 0,
      path,
      "Expected nonblank Logs query",
    );
    // Tripwire only. Review complete KQL and substitutions even when this passes.
    requireCondition(
      !/\b(?:app|workspace|cluster|database|externaldata|external_table)\s*\(|\/subscriptions\/|^\s*\./im.test(
        content.query,
      ),
      path,
      "Unexpected query or external resource reference",
    );
    for (const [key, allowed] of Object.entries(presentationFields)) {
      if (Object.hasOwn(content, key)) {
        const settings = content[key];
        const settingsPath = `${path}.${key}`;
        fields(settings, allowed, settingsPath);
        checkPresentation(settings, allowed, settingsPath);
      }
    }
  } else {
    requireCondition(
      typeof content.json === "string" &&
        !/[[\]<>\\]|\b(?:https?:\/\/|mailto:|www\.)/i.test(content.json),
      path,
      "Expected plain Markdown without links, images, or HTML",
    );
  }
}

try {
  const workbook = JSON.parse(readFileSync(process.argv[2] ?? template, "utf8"));
  checkStrings(workbook, "workbook");
  fields(workbook, "version items layout $schema", "workbook");
  requireCondition(
    workbook.version === "Notebook/1.0" && workbook.$schema === schema,
    "workbook",
    "Unexpected workbook format",
  );
  fields(workbook.layout, "type", "workbook.layout");
  visitList(workbook.items, "workbook.items", checkItem);
  console.log(
    "Workbook review checks passed. Manually review KQL and renderer settings in the diff.",
  );
} catch (error) {
  // JSON.parse diagnostics can quote input, so do not print their untrusted text to CI logs.
  console.error(
    error instanceof SyntaxError
      ? "Invalid workbook JSON (including parameter choices)"
      : error.message,
  );
  process.exitCode = 1;
}
