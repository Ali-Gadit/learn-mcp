import {
  DIRECTORY_MIME_TYPE,
  SkillsExtension,
  skillEntry,
  type Skill,
  type SkillReadResult,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import { forResolvedTenant } from "./db";
import { getCompanyPlaybook, renderCompanyPlaybookMarkdown } from "./playbook";
import {
  monthlySalesReviewReportFormatMd,
  monthlySalesReviewSkillMd,
} from "../dist/skills/bundles";
import { getTenantContext } from "./tenant";

export const SHARED_REVIEW_SKILL_URI = "skill://monthly-sales-review/SKILL.md";
export const SHARED_REVIEW_REPORT_FORMAT_URI =
  "skill://monthly-sales-review/references/REPORT-FORMAT.md";
export const COMPANY_PLAYBOOK_SKILL_URI = "skill://company-playbook/SKILL.md";

const utf8Encoder = new TextEncoder();

function normalizeSkillUri(uri: string): string | null {
  try {
    return new URL(uri).href;
  } catch {
    return null;
  }
}

async function loadCompanyPlaybookSkillData(runtimeEnv: Env): Promise<{
  skill: Skill;
  markdown: string;
}> {
  const tenant = getTenantContext();
  const playbook = await forResolvedTenant(runtimeEnv, tenant, (tx) =>
    getCompanyPlaybook(tx, tenant.orgId),
  );
  const markdown = renderCompanyPlaybookMarkdown(playbook);
  const skill = await skillEntry("company-playbook", {
    "SKILL.md": markdown,
  });
  return { skill, markdown };
}

async function buildSharedReviewSkill(): Promise<Skill> {
  return skillEntry("monthly-sales-review", {
    "SKILL.md": monthlySalesReviewSkillMd,
    "references/REPORT-FORMAT.md": monthlySalesReviewReportFormatMd,
  });
}

/**
 * Builds the `io.modelcontextprotocol/skills` extension backed by:
 * 1) Shared `monthly-sales-review` skill (`SKILL.md` + `references/REPORT-FORMAT.md`)
 * 2) Per-company `company-playbook` skill hydrated from Neon under the caller's verified TenantContext
 * All skill lists, entries, and directory responses carry `cacheScope: "private"` and `ttlMs: 0`.
 */
export function createStockroomSkillsExtension(
  runtimeEnv: Env,
): SkillsExtension {
  const source: SkillSource = {
    async list() {
      const [sharedSkill, companyPlaybook] = await Promise.all([
        buildSharedReviewSkill(),
        loadCompanyPlaybookSkillData(runtimeEnv),
      ]);
      return {
        skills: [companyPlaybook.skill, sharedSkill],
      };
    },

    async get(uri) {
      const canonical = normalizeSkillUri(uri);
      if (!canonical) return undefined;
      if (canonical === SHARED_REVIEW_SKILL_URI) {
        return buildSharedReviewSkill();
      }
      if (canonical === COMPANY_PLAYBOOK_SKILL_URI) {
        return (await loadCompanyPlaybookSkillData(runtimeEnv)).skill;
      }
      return undefined;
    },

    async read(uri): Promise<SkillReadResult | undefined> {
      const canonical = normalizeSkillUri(uri);
      if (!canonical) return undefined;
      if (canonical === SHARED_REVIEW_SKILL_URI) {
        return { text: monthlySalesReviewSkillMd, mimeType: "text/markdown" };
      }
      if (canonical === SHARED_REVIEW_REPORT_FORMAT_URI) {
        return {
          text: monthlySalesReviewReportFormatMd,
          mimeType: "text/markdown",
        };
      }
      if (canonical === COMPANY_PLAYBOOK_SKILL_URI) {
        const { markdown } = await loadCompanyPlaybookSkillData(runtimeEnv);
        return { text: markdown, mimeType: "text/markdown" };
      }
      return undefined;
    },

    async readDirectory(uri) {
      const canonical = normalizeSkillUri(uri);
      if (!canonical) return undefined;

      if (canonical === "skill://monthly-sales-review") {
        return {
          resources: [
            {
              uri: SHARED_REVIEW_SKILL_URI,
              name: "SKILL.md",
              mimeType: "text/markdown",
              size: utf8Encoder.encode(monthlySalesReviewSkillMd).byteLength,
            },
            {
              uri: "skill://monthly-sales-review/references",
              name: "references",
              mimeType: DIRECTORY_MIME_TYPE,
            },
          ],
        };
      }

      if (canonical === "skill://monthly-sales-review/references") {
        return {
          resources: [
            {
              uri: SHARED_REVIEW_REPORT_FORMAT_URI,
              name: "REPORT-FORMAT.md",
              mimeType: "text/markdown",
              size: utf8Encoder.encode(monthlySalesReviewReportFormatMd)
                .byteLength,
            },
          ],
        };
      }

      if (canonical === "skill://company-playbook") {
        const { markdown } = await loadCompanyPlaybookSkillData(runtimeEnv);
        return {
          resources: [
            {
              uri: COMPANY_PLAYBOOK_SKILL_URI,
              name: "SKILL.md",
              mimeType: "text/markdown",
              size: utf8Encoder.encode(markdown).byteLength,
            },
          ],
        };
      }

      return undefined;
    },

    async listResources() {
      const tenant = getTenantContext();
      const playbook = await forResolvedTenant(runtimeEnv, tenant, (tx) =>
        getCompanyPlaybook(tx, tenant.orgId),
      );
      const playbookMd = renderCompanyPlaybookMarkdown(playbook);
      return [
        {
          uri: COMPANY_PLAYBOOK_SKILL_URI,
          name: "company-playbook",
          description:
            "Per-company plain-data sales targets, product terms, and sign-off checklist.",
          mimeType: "text/markdown",
          size: utf8Encoder.encode(playbookMd).byteLength,
        },
        {
          uri: SHARED_REVIEW_SKILL_URI,
          name: "monthly-sales-review",
          description:
            "Shared Stockroom procedure for preparing a monthly sales review with widgets and Neon totals.",
          mimeType: "text/markdown",
          size: utf8Encoder.encode(monthlySalesReviewSkillMd).byteLength,
        },
      ];
    },
  };

  return new SkillsExtension({
    source,
    cacheHint: {
      cacheScope: "private",
      ttlMs: 0,
    },
    strict: true,
  });
}
