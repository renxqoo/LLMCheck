import React from "react";
import type { TargetSummary } from "@llmcheck/spec";
import { api } from "../../api/index.ts";
import { useI18n } from "../../shared/i18n/index.tsx";
import { EmptyState, Icons } from "../../shared/ui/index.ts";
import { toErrorMessage } from "../../shared/utils/errors.ts";

interface SavedTargetsCardProps {
  targets: TargetSummary[];
  onDeleted: () => void;
  onError: (message: string | null) => void;
}

export function SavedTargetsCard({
  targets,
  onDeleted,
  onError,
}: SavedTargetsCardProps) {
  const { t } = useI18n();

  const handleDelete = async (id: string) => {
    onError(null);
    try {
      await api.deleteTarget(id);
      onDeleted();
    } catch (err) {
      onError(toErrorMessage(err));
    }
  };

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2 className="card-title">
            {t(
              `已保存目标 (${targets.length})`,
              `Saved Targets (${targets.length})`,
            )}
          </h2>
        </div>
      </div>
      {targets.length === 0 ? (
        <EmptyState
          icon={<Icons.Server size={18} />}
          title={t("尚未保存任何目标", "No targets saved yet")}
          description={t(
            "在上方添加官方或中转站端点后，可在工作台、渠道验收和巡检监控中一键复用。",
            "Add an official or relay endpoint above to reuse it across Workbench, Channel Checks, and Monitors.",
          )}
        />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{t("名称", "Name")}</th>
                <th>{t("端点地址", "Endpoint")}</th>
                <th>{t("密钥摘要", "Key")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {targets.map((target) => (
                <tr key={target.id}>
                  <td>
                    <div className="mono fw-semibold">{target.name}</div>
                    <div className="muted">{target.protocols.join(", ")}</div>
                  </td>
                  <td className="mono muted">{target.baseUrl}</td>
                  <td className="mono">{target.apiKeyPreview}</td>
                  <td className="text-right">
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() => void handleDelete(target.id)}
                    >
                      {t("删除", "Delete")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
