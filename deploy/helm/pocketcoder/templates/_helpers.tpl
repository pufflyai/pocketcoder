{{- define "pocketcoder.labels" -}}
app.kubernetes.io/name: pocketcoder-server
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | quote }}
{{- end }}

{{- define "pocketcoder.selector" -}}
app.kubernetes.io/name: pocketcoder-server
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "pocketcoder.workspaceNamespace" -}}
{{- default .Release.Namespace .Values.workspace.namespace -}}
{{- end }}

{{- define "pocketcoder.dataClaim" -}}
{{- default (printf "%s-data" .Release.Name) .Values.data.existingClaim -}}
{{- end }}

{{- define "pocketcoder.journalClaim" -}}
{{- default (printf "%s-journal" .Release.Name) .Values.journal.existingClaim -}}
{{- end }}

{{- define "pocketcoder.templatesConfigMap" -}}
{{- default (printf "%s-templates" .Release.Name) .Values.templates.configMap -}}
{{- end }}

{{/* Database settings shared by the migration step and the controller. */}}
{{- define "pocketcoder.databaseEnv" -}}
{{- if eq .Values.store.kind "postgres" }}
- name: POCKETCODER_STORE
  value: postgres
- name: POCKETCODER_DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ .Values.store.database.urlSecret.name }}
      key: {{ .Values.store.database.urlSecret.key }}
- name: POCKETCODER_DATABASE_SCHEMA
  value: {{ .Values.store.database.schema | quote }}
{{- if .Values.store.database.caConfigMap.name }}
- name: NODE_EXTRA_CA_CERTS
  value: /etc/pocketcoder/database-ca/{{ .Values.store.database.caConfigMap.key }}
{{- end }}
{{- else }}
- name: POCKETCODER_STORE
  value: pglite
{{- end }}
{{- end }}

{{- define "pocketcoder.databaseMounts" -}}
{{- if and (eq .Values.store.kind "postgres") .Values.store.database.caConfigMap.name }}
- name: database-ca
  mountPath: /etc/pocketcoder/database-ca
  readOnly: true
{{- end }}
{{- end }}

{{/* Where workspaces run: Kubernetes Jobs, or VMs on a private E2B installation. */}}
{{- define "pocketcoder.driverEnv" -}}
{{- if eq .Values.driver "e2b" }}
{{- if .Values.rivet.enabled }}
- name: POCKETCODER_RIVET_ENDPOINT
  value: {{ .Values.rivet.endpoint | quote }}
- name: POCKETCODER_RIVET_NAMESPACE
  value: {{ .Values.rivet.namespace | quote }}
- name: POCKETCODER_RIVET_POOL
  value: {{ .Values.rivet.pool | quote }}
- name: POCKETCODER_RIVET_TOKEN_FILE
  value: /etc/pocketcoder/rivet/client-token
{{- end }}
- name: POCKETCODER_E2B_API_URL
  value: {{ .Values.e2b.apiUrl | quote }}
- name: POCKETCODER_E2B_SANDBOX_URL
  value: {{ .Values.e2b.sandboxUrl | quote }}
- name: POCKETCODER_E2B_NAMESPACE
  value: {{ .Values.e2b.namespace | quote }}
- name: POCKETCODER_E2B_API_KEY_FILE
  value: /etc/pocketcoder/e2b/team-api-key
- name: POCKETCODER_WORKSPACE_SERVER_URL
  value: {{ printf "http://%s:%v" .Values.e2b.agentClusterIP .Values.service.agentPort | quote }}
{{- with .Values.e2b.egressImage }}
- name: POCKETCODER_EGRESS_IMAGE
  value: {{ . | quote }}
{{- end }}
- name: POCKETCODER_WORKLOAD_LIMITS
  value: {{ .Values.e2b.workloadLimits | toJson | quote }}
- name: POCKETCODER_INPUT_STORAGE
  value: {{ .Values.e2b.inputStorage | toJson | quote }}
# VM files live in the VMs and in session recovery points. The data volume only holds
# finite job outputs, copied back from each VM before it stops, until they become exports.
- name: POCKETCODER_STORAGE_BACKEND
  value: filesystem
- name: POCKETCODER_WORKSPACE_DATA_DIR
  value: /var/lib/pocketcoder/workspaces
- name: POCKETCODER_CHECKPOINT_DIR
  value: /var/lib/pocketcoder/checkpoints
- name: POCKETCODER_SECRET_PROVIDER
  value: disabled
{{- else }}
- name: POCKETCODER_KUBERNETES_NAMESPACE
  value: {{ include "pocketcoder.workspaceNamespace" . | quote }}
- name: POCKETCODER_KUBERNETES_SERVICE_ACCOUNT
  value: {{ .Values.workspace.serviceAccount.name | quote }}
{{- with .Values.workspace.runtimeClassName }}
- name: POCKETCODER_KUBERNETES_RUNTIME_CLASS
  value: {{ . | quote }}
{{- end }}
{{- with .Values.workspace.nodeSelector }}
- name: POCKETCODER_KUBERNETES_NODE_SELECTOR
  value: {{ . | toJson | quote }}
{{- end }}
{{- with .Values.workspace.tolerations }}
- name: POCKETCODER_KUBERNETES_TOLERATIONS
  value: {{ . | toJson | quote }}
{{- end }}
- name: POCKETCODER_WORKSPACE_SERVER_URL
  value: {{ default (printf "http://pocketcoder-agent.%s.svc:%v" .Release.Namespace .Values.service.agentPort) .Values.workspace.serverUrl | quote }}
- name: POCKETCODER_STORAGE_BACKEND
  value: {{ .Values.checkpoints.backend | quote }}
{{- if ne .Values.checkpoints.backend "disabled" }}
- name: POCKETCODER_CHECKPOINT_DIR
  value: /var/lib/pocketcoder/checkpoints
{{- end }}
- name: POCKETCODER_SECRET_PROVIDER
  value: kubernetes
{{- end }}
{{- end }}
