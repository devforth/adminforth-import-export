import { AdminForthPlugin, suggestIfTypo, AdminForthFilterOperators, Filters, AdminForthDataTypes, rejectApiRawFilters, interpretResource, ActionCheckSource, AllowedActionsEnum } from "adminforth";
import type { IAdminForth, IHttpServer, AdminForthResourceColumn, AdminForthPageInjectionDeclaration, AdminForthResource, AdminUser, HttpExtra } from "adminforth";
import type { BeforeExportWriteFunction, PluginOptions } from './types.js';
import type BackgroundJobsPlugin from '@adminforth/background-jobs';
import pLimit from 'p-limit';
import { z } from "zod";
import {
  DEFAULT_READ_CHUNK_SIZE,
  EXPORT_CSV_JOB_HANDLER_NAME,
  MINIMAL_BUFFER_SIZE_MB,
  getExportDownloadUrl,
  runExportCsvJob,
  startExport,
} from './exportMultipartUpload.js';

const SIZE_PROBE_ROWS = 20;
/**
 * Rows held as JS objects cost several times more than their serialized form (per-property
 * overhead, 2 bytes per char in non-latin1 strings), so the RAM guess is scaled up.
 */
const RAM_OVERHEAD_FACTOR = 4;
const DEFAULT_EXPORT_VIA_UPLOAD_BUFFER_SIZE_MB = 5;
/** Databases limit the number of values in one query, SQLite to 32766. */
const KEYS_PER_QUERY = 1000;

const exportCsvBodySchema = z.object({
  filters: z.any(),
  sort: z.any(),
  selectedIds: z.array(z.any()).optional(),
}).strict();

const startExportJobBodySchema = z.object({
  filters: z.any(),
  sort: z.any(),
  selectedIds: z.array(z.any()).optional(),
  totalRows: z.number().int().nonnegative().optional(),
}).strict();

const exportDownloadUrlBodySchema = z.object({
  jobId: z.union([z.string(), z.number()]),
}).strict();

const importCsvBodySchema = z.object({
  data: z.record(z.string(), z.array(z.unknown())),
}).strict();

/** A CSV keeps an empty cell where the record has no value. */
function isEmptyCell(value: unknown): boolean {
  return value === null || value === undefined || value === '';
}

/** '12.50' and '12.5' are the same decimal. The digits stay text, because a JS number rounds long values. */
function trimDecimal(value: unknown): string {
  return String(value).trim().replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

/** JSON and array columns come back from the CSV parsed, so values are compared by content. */
function importedValueIsUnchanged(imported: unknown, stored: unknown, type?: AdminForthDataTypes): boolean {
  if (isEmptyCell(imported) && isEmptyCell(stored)) {
    return true;
  }
  if (type === AdminForthDataTypes.DATE) {
    // files exported with an older MySQL connector, and columns that are no DATE in the database, have the day with a time
    [imported, stored] = [imported, stored].map((day) => JSON.parse(JSON.stringify(day ?? null).replace(/T00:00:00(\.000)?Z"$/, '"')));
  }
  if (type === AdminForthDataTypes.DECIMAL && typeof stored === 'string' && !isEmptyCell(imported)) {
    // a number comes from an Excel cell, which keeps 15 digits at most
    return typeof imported === 'number' ? Number(stored) === imported : trimDecimal(imported) === trimDecimal(stored);
  }
  // Postgres returns BIGINT and NUMERIC as text
  const isNumber = typeof stored === 'number'
    || (typeof imported === 'number' && (type === AdminForthDataTypes.INTEGER || type === AdminForthDataTypes.FLOAT));
  return JSON.stringify(imported) === JSON.stringify(stored) || (isNumber && !isEmptyCell(imported) && !isEmptyCell(stored) && Number(imported) === Number(stored));
}

/** An older core or MongoDB connector rounds or refuses such text, and ClickHouse shows it rounded, so there it stays a number. */
function keepsLongIntegers(connector: any, column: AdminForthResourceColumn): boolean {
  if (/Int\d/.test(column._underlineType ?? '')) {
    return false;
  }
  try {
    const values = connector.getPrimaryKeyValues({ columns: [{ ...column, primaryKey: true }] }, '9007199254740993');
    return String(values[column.name]) === '9007199254740993';
  } catch {
    return false;
  }
}

export default class ImportExport extends AdminForthPlugin {
  options: PluginOptions;
  auditLogPlugin: Record<string, any> | undefined;
  backgroundJobsPlugin: any;
 
  constructor(options: PluginOptions) {
    super(options, import.meta.url);
    this.options = options;
  }

  private isRowValid(row: Record<string, unknown>, oldRecord?: any): string[] {
    let errors = [];
    for (const col of Object.keys(row)) {
      const resourceCol = this.resourceConfig.columns.find(c => c.name === col);
      if (!resourceCol) {
        errors.push(`Column '${col}' not found in resource configuration.`);
        continue;
      }    
      if (resourceCol.backendOnly) {
        errors.push(`Column '${col}' is backend only and cannot be imported.`);
      }
      // a stored value that has left the enum since stays importable, only a change to it is checked
      if (resourceCol.enum && !(oldRecord && importedValueIsUnchanged(row[col], oldRecord[col], resourceCol.type)) && (!isEmptyCell(row[col]) || resourceCol.required?.create || resourceCol.required?.edit) && ![row[col]].flat().every(v => resourceCol.enum!.some(e => e.value === v))) {
        errors.push(`Column '${col}' has an enum of [${resourceCol.enum.map(e => e.label).join(', ')}] but got value '${row[col]}'.`);
      }
    }
    return errors;
  }

  private async tryToAuditLogAction(actionName: 'import' | 'export', actionDetails: string, adminUser: AdminUser, headers?: Record<string, string> ) {
    if (!this.auditLogPlugin) {
      console.warn('AuditLogPlugin not found, skipping audit log for action:', actionDetails);
      return;
    }
    try {
      await this.auditLogPlugin.logCustomAction({
        resourceId: this.resourceConfig.resourceId,
        recordId: null,
        actionId: actionName,
        oldData: null,
        data: {
          details: actionDetails,

        },
        user: adminUser,
        headers: headers || {},
      });
    } catch (e) {
      console.error('Failed to log action to AuditLogPlugin:', e);
    }
  }

  /**
   * When user exported a manual selection, the selection itself becomes the only filter.
   */
  private resolveExportFilters(
    filters: any,
    selectedIds?: unknown[]
  ): { ok: boolean; filters?: any; error?: string } {
    if (!Array.isArray(selectedIds) || selectedIds.length === 0) {
      return { ok: true, filters };
    }
    const primaryKeyColumn = this.resourceConfig.columns.find(col => col.primaryKey);
    if (!primaryKeyColumn) {
      return { ok: false, error: 'Cannot export selected records: resource has no primary key' };
    }
    return {
      ok: true,
      filters: [{
        field: primaryKeyColumn.name,
        operator: AdminForthFilterOperators.IN,
        value: selectedIds,
      }],
    };
  }

  private async ensureAnyAllowed(
    adminUser: AdminUser,
    checks: { source: ActionCheckSource; action: AllowedActionsEnum }[],
    meta: Record<string, unknown> = {}
  ): Promise<{ ok: boolean; error?: string }> {
    for (const { source, action } of checks) {
      const { allowedActions } = await interpretResource(
        adminUser,
        this.resourceConfig,
        meta,
        source,
        this.adminforth
      );

      if (allowedActions[action] === true) {
        return { ok: true };
      }
    }

    return {
      ok: false,
      error: 'Action is not allowed',
    };
  }

  /**
   * Writes of an import: on behalf of the user who started it, with their permissions, row scope
   * and the column rules of the create and edit forms, or as a system write when the import is
   * started from code without a user.
   */
  private importWriter({ adminUser, extra, oldRecord }: { adminUser?: AdminUser; extra?: HttpExtra; oldRecord?: any }) {
    const resource = this.adminforth.resource(this.resourceConfig.resourceId);
    return adminUser
      ? resource.asUser(adminUser, { meta: { requestBody: extra?.body }, extra, oldRecord })
      : resource.asSystem({ extra, oldRecord });
  }

  /**
   * Reads of an export and of the import check: as the user who started them, so they see exactly
   * the rows of their list (permission, row scope, readable columns), or plain reads when started
   * from code without a user.
   */
  public recordsReader(adminUser?: AdminUser, extra?: HttpExtra, requestBody: unknown = extra?.body) {
    const resource = this.adminforth.resource(this.resourceConfig.resourceId);
    return adminUser ? resource.asUser(adminUser, { meta: { requestBody }, extra }) : resource;
  }

  async modifyResourceConfig(adminforth: IAdminForth, resourceConfig: AdminForthResource) {
    super.modifyResourceConfig(adminforth, resourceConfig);
    if (!resourceConfig.options.pageInjections) {
      resourceConfig.options.pageInjections = {};
    }
    if (!resourceConfig.options.pageInjections.list) {
      resourceConfig.options.pageInjections.list = {};
    }
    if (!resourceConfig.options.pageInjections.list.threeDotsDropdownItems) {
      resourceConfig.options.pageInjections.list.threeDotsDropdownItems = [];
    }
    const dropdownItems = resourceConfig.options.pageInjections.list.threeDotsDropdownItems as AdminForthPageInjectionDeclaration[];
    dropdownItems.push({
      file: this.componentPath('ExportCsv.vue'),
      meta: {
        pluginInstanceId: this.pluginInstanceId,
        exportViaUpload: !!this.options.exportViaUpload,
        fileFormat: this.options.fileFormat ?? 'csv',
      }
    });

    if (this.options.importEnabled !== false) {
      dropdownItems.push({
        file: this.componentPath('ImportCsv.vue'),
        meta: {
          pluginInstanceId: this.pluginInstanceId,
          fileFormat: this.options.fileFormat ?? 'csv',
        },
        // the same answer as for the Create and Edit buttons of the core
        isVisible: async ({ adminUser }) => {
          const { allowedActions } = await interpretResource(adminUser, resourceConfig, {}, ActionCheckSource.DisplayButtons, adminforth);
          return allowedActions.create === true || allowedActions.edit === true;
        },
      });
    }

    if (this.options.exportViaUpload) {
      // the job window finds the view by its name, so it has to be in the panel build
      (adminforth.config.componentsToExplicitRegister ??= []).push({ file: this.componentPath('ExportCsvJobViewComponent.vue') });
    }

    // simply modify resourceConfig or adminforth.config. You can get access to plugin options via this.options;
  }
  
  validateConfigAfterDiscover(adminforth: IAdminForth, resourceConfig: AdminForthResource) {
    // optional method where you can safely check field types after database discovery was performed
    if (this.options.fileFormat && !['csv', 'xlsx'].includes(this.options.fileFormat)) {
      throw new Error(`fileFormat must be either 'csv' or 'xlsx', got '${this.options.fileFormat}'`);
    }
    this.validateColumnsToExport();
    this.validateExportHooks();
    try {
      this.auditLogPlugin = this.adminforth.getPluginByClassName('AuditLogPlugin');
    } catch (e) {
      console.warn('Failed to get AuditLogPlugin for import-export plugin. Audit logging will be skipped.');
    }

    if (this.options.exportViaUpload) {
      const backgroundJobsPlugin = adminforth.getPluginsByClassName('BackgroundJobsPlugin').length && adminforth.getPluginByClassName<BackgroundJobsPlugin>('BackgroundJobsPlugin');

      if (!backgroundJobsPlugin) {
        throw new Error(`BackgroundJobsPlugin is required for export of big dataset to work, please add it to your plugins`);
      }

      if (!this.options.exportViaUpload.storageAdapter) {
        throw new Error(`exportViaUpload.storageAdapter is required for export of big dataset to work`);
      }

      if (this.options.exportViaUpload.bufferSizeMb === undefined) {
        this.options.exportViaUpload.bufferSizeMb = MINIMAL_BUFFER_SIZE_MB;
      } else if (this.options.exportViaUpload.bufferSizeMb < MINIMAL_BUFFER_SIZE_MB) {
        throw new Error(`exportViaUpload.bufferSizeMb must be at least ${MINIMAL_BUFFER_SIZE_MB}, got ${this.options.exportViaUpload.bufferSizeMb}`);
      }

      if (this.options.exportViaUpload.readChunkSize === undefined) {
        this.options.exportViaUpload.readChunkSize = DEFAULT_READ_CHUNK_SIZE;
      } else if (!Number.isInteger(this.options.exportViaUpload.readChunkSize) || this.options.exportViaUpload.readChunkSize < 1) {
        throw new Error(`exportViaUpload.readChunkSize must be a positive integer, got ${this.options.exportViaUpload.readChunkSize}`);
      }

      this.options.exportViaUpload.storageAdapter.setupLifecycle(
        `${this.resourceConfig.resourceId}-${this.pluginInstanceId}`
      )?.catch((e) => console.error('Failed to set up the storage for exportViaUpload:', e));

      backgroundJobsPlugin.registerTaskHandler({
        jobHandlerName: `${EXPORT_CSV_JOB_HANDLER_NAME}-${this.pluginInstanceId}`,
        handler: async ({ jobId, getState }) => {
          await runExportCsvJob(this, { jobId, getState });
        },
        // whole export is a single task which streams the file, there is nothing to parallelize
        parallelLimit: 1,
      })

      backgroundJobsPlugin.registerTaskDetailsComponent({
        jobHandlerName: `${EXPORT_CSV_JOB_HANDLER_NAME}-${this.pluginInstanceId}`,
        component: {
          file: this.componentPath('ExportCsvJobViewComponent.vue'),
          meta: {
            pluginInstanceId: this.pluginInstanceId,
            fileFormat: this.options.fileFormat ?? 'csv',
          },
        },
      })
    }
  }

  private validateColumnsToExport() {
    const names = this.options.columnsToExport;
    if (names === undefined) {
      return;
    }
    if (!Array.isArray(names)) {
      throw new Error(`columnsToExport must be an array of column names, got '${typeof names}'`);
    }
    if (names.length === 0) {
      throw new Error('columnsToExport must name at least one column, remove the option to export all columns');
    }

    const seen = new Set<string>();
    for (const name of names) {
      if (seen.has(name)) {
        throw new Error(`Column '${name}' is listed in columnsToExport more than once`);
      }
      seen.add(name);

      const column = this.resourceConfig.columns.find((col) => col.name === name);
      if (!column) {
        const similar = suggestIfTypo(this.resourceConfig.columns.map((col) => col.name), name);
        throw new Error(
          `Column '${name}' from columnsToExport not found in resource '${this.resourceConfig.resourceId}'.`
          + (similar ? ` Did you mean '${similar}'?` : '')
        );
      }
      if (column.backendOnly) {
        throw new Error(
          `Column '${name}' from columnsToExport is backendOnly and can't be exported. `
          + `Drop backendOnly from the column or remove it from columnsToExport`
        );
      }
    }

    const virtualNames = names.filter(
      (name) => this.resourceConfig.columns.find((col) => col.name === name)?.virtual
    );
    if (virtualNames.length && !this.options.hooks?.export?.beforeWrite) {
      console.warn(
        `ImportExport: resource '${this.resourceConfig.resourceId}' exports virtual column(s) `
        + `${virtualNames.map((name) => `'${name}'`).join(', ')} but has no hooks.export.beforeWrite `
        + `to fill them, so these columns will be empty in the file`
      );
    }
  }

  private validateExportHooks() {
    const hooks = this.options.hooks?.export?.beforeWrite;
    if (hooks === undefined) {
      return;
    }
    const hookList = Array.isArray(hooks) ? hooks : [hooks];
    if (hookList.some((hook) => typeof hook !== 'function')) {
      throw new Error('hooks.export.beforeWrite must be a function or an array of functions');
    }
  }

  instanceUniqueRepresentation(pluginOptions: any) : string {
    // optional method to return unique string representation of plugin instance. 
    // Needed if plugin can have multiple instances on one resource 
    return 'single';
  }

  setupEndpoints(server: IHttpServer) {
    server.endpoint({
      method: 'POST',
      path: `/plugin/${this.pluginInstanceId}/export-csv`,
      agent: {
        onlyReadsData: true,
        callsExternalServices: false,
      },
      request_schema: exportCsvBodySchema,
      handler: async ({ body, adminUser, headers }) => {
        const { filters, sort, selectedIds } = body as z.infer<typeof exportCsvBodySchema>;
        if (!filters || !sort) {
          return { ok: false, error: 'Missing filters or sort in request body' };
        }
        const access = await this.ensureAnyAllowed(
          adminUser,
          [
            { source: ActionCheckSource.ListRequest, action: AllowedActionsEnum.list },
            { source: ActionCheckSource.ShowRequest, action: AllowedActionsEnum.show },
          ],
          { requestBody: body }
        );
        if (!access.ok) {
          return { ok: false, error: access.error };
        }
        const rawFilterError = rejectApiRawFilters(body.filters);
        if (rawFilterError) {
          return rawFilterError;
        }

        const effectiveFilters = this.resolveExportFilters(filters, selectedIds);
        if (!effectiveFilters.ok) {
          return { ok: false, error: effectiveFilters.error };
        }

        return this.exportCsv(effectiveFilters.filters, sort, { adminUser, headers });
      }
    });

    if (this.options.importEnabled !== false) {
      server.endpoint({
        method: 'POST',
        path: `/plugin/${this.pluginInstanceId}/import-csv`,
        agent: { requiresHumanApproval: true, callsExternalServices: false },
        request_schema: importCsvBodySchema,
        handler: async ({ body, adminUser, query, headers, cookies, requestUrl, response }) => {
          const { data } = body as z.infer<typeof importCsvBodySchema>;
          if (!data || typeof data !== 'object') {
            return { ok: false, error: 'Invalid data format. Expected an object with column names as keys and arrays of values as values.' };
          }
          const createEditAccess = await this.ensureAnyAllowed(
            adminUser,
            [
              { source: ActionCheckSource.CreateRequest, action: AllowedActionsEnum.create },
              { source: ActionCheckSource.EditRequest, action: AllowedActionsEnum.edit }
            ],
            { requestBody: body }
          );
          if (!createEditAccess.ok) {
            return { ok: false, error: createEditAccess.error };
          }
          return this.importCsv(data, {
            adminUser,
            headers,
            extra: { body, query, headers, cookies, requestUrl, response },
          });
        }
      });

      server.endpoint({
        method: 'POST',
        path: `/plugin/${this.pluginInstanceId}/import-csv-new-only`,
        agent: {
          requiresHumanApproval: false,
          callsExternalServices: false,
        },
        request_schema: importCsvBodySchema,
        handler: async ({ body, adminUser, query, headers, cookies, requestUrl, response }) => {
          const { data } = body as z.infer<typeof importCsvBodySchema>;
          if (!data || typeof data !== 'object') {
            return { ok: false, error: 'Invalid data format. Expected an object with column names as keys and arrays of values as values.' };
          }
          const access = await this.ensureAnyAllowed(
            adminUser,
            [{ source: ActionCheckSource.CreateRequest, action: AllowedActionsEnum.create }],
            { requestBody: body }
          );
          if (!access.ok) {
            return { ok: false, error: access.error };
          }
          return this.importCsvNewOnly(data, {
            adminUser,
            headers,
            extra: { body, query, headers, cookies, requestUrl, response },
          });
        }
      });

      server.endpoint({
        method: 'POST',
        path: `/plugin/${this.pluginInstanceId}/check-records`,
        agent: {
          onlyReadsData: true,
          callsExternalServices: false,
        },
        request_schema: importCsvBodySchema,
        handler: async ({ body, adminUser }) => {
          const { data } = body as z.infer<typeof importCsvBodySchema>;
          const access = await this.ensureAnyAllowed(
            adminUser,
            [
              { source: ActionCheckSource.ListRequest, action: AllowedActionsEnum.list },
              { source: ActionCheckSource.ShowRequest, action: AllowedActionsEnum.show },
            ],
            { requestBody: body }
          );
          if (!access.ok) {
            return { ok: false, error: access.error };
          }
          try {
            return await this.checkRecords(data, adminUser);
          } catch (e) {
            return { ok: false, error: (e as Error).message };
          }
        }
      });
    }

    server.endpoint({
      method: 'POST',
      path: `/plugin/${this.pluginInstanceId}/start-export-job`,
      agent: {
        requiresHumanApproval: false,
        callsExternalServices: true,
      },
      request_schema: startExportJobBodySchema,
      handler: async ({ body, adminUser, headers }) => {
        const { filters, sort, selectedIds, totalRows } = body as z.infer<typeof startExportJobBodySchema>;
        if (!this.options.exportViaUpload) {
          return { ok: false, error: 'Big dataset export is not enabled for this resource' };
        }
        if (!filters || !sort) {
          return { ok: false, error: 'Missing filters or sort in request body' };
        }
        const access = await this.ensureAnyAllowed(
          adminUser,
          [
            { source: ActionCheckSource.ListRequest, action: AllowedActionsEnum.list },
            { source: ActionCheckSource.ShowRequest, action: AllowedActionsEnum.show },
          ],
          { requestBody: body }
        );
        if (!access.ok) {
          return { ok: false, error: access.error };
        }
        const rawFilterError = rejectApiRawFilters(body.filters);
        if (rawFilterError) {
          return rawFilterError;
        }

        const effectiveFilters = this.resolveExportFilters(filters, selectedIds);
        if (!effectiveFilters.ok) {
          return { ok: false, error: effectiveFilters.error };
        }

        const effectiveTotalRows = Array.isArray(selectedIds) && selectedIds.length > 0
          ? selectedIds.length
          : totalRows;

        this.tryToAuditLogAction(
          'export',
          `Started background CSV export with filters: ${JSON.stringify(effectiveFilters.filters)} and sort: ${JSON.stringify(sort)}`,
          adminUser,
          headers
        );

        try {
          return await startExport(this, {
            filters: effectiveFilters.filters,
            sort,
            adminUser,
            totalRows: effectiveTotalRows,
          });
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : 'Failed to start export job' };
        }
      },
    })

    server.endpoint({
      method: 'POST',
      path: `/plugin/${this.pluginInstanceId}/export-job-download-url`,
      agent: {
        onlyReadsData: true,
        callsExternalServices: true,
      },
      request_schema: exportDownloadUrlBodySchema,
      handler: async ({ body, adminUser }) => {
        const { jobId } = body as z.infer<typeof exportDownloadUrlBodySchema>;
        if (!this.options.exportViaUpload) {
          return { ok: false, error: 'Big dataset export is not enabled for this resource' };
        }
        const access = await this.ensureAnyAllowed(
          adminUser,
          [
            { source: ActionCheckSource.ListRequest, action: AllowedActionsEnum.list },
            { source: ActionCheckSource.ShowRequest, action: AllowedActionsEnum.show },
          ],
          { requestBody: body }
        );
        if (!access.ok) {
          return { ok: false, error: access.error };
        }
        try {
          return await getExportDownloadUrl(this, jobId, adminUser);
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : 'Failed to build download link' };
        }
      },
    })
  }

  /** Resolves the ordered columns shared by both export modes. */
  public getExportColumns(): {
    columns: AdminForthResourceColumn[];
    fields: string[];
    columnsToForceQuote: boolean[];
  } {
    const selected = this.options.columnsToExport;
    const columns = (selected
      ? selected
        .map((name) => this.resourceConfig.columns.find((col) => col.name === name))
        .filter((col): col is AdminForthResourceColumn => !!col)
      : this.resourceConfig.columns.filter((col) => !col.virtual)
    ).filter((col) => !col.backendOnly);

    return {
      columns,
      fields: columns.map((col) => col.name),
      columnsToForceQuote: columns.map((col) => (
        col.type !== AdminForthDataTypes.FLOAT
        && col.type !== AdminForthDataTypes.INTEGER
        && col.type !== AdminForthDataTypes.BOOLEAN
        && col.type !== AdminForthDataTypes.DECIMAL
      )),
    };
  }

  public async runBeforeExportWriteHooks(
    params: {
      records: Record<string, any>[];
      columns: AdminForthResourceColumn[];
      exportMode: 'classical' | 'upload';
      batchOffset: number;
      adminUser?: AdminUser;
    }
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const hooks = this.options.hooks?.export?.beforeWrite;
    const hookList: BeforeExportWriteFunction[] = Array.isArray(hooks) ? hooks : (hooks ? [hooks] : []);
    if (!hookList.length) {
      return { ok: true };
    }

    for (const hook of hookList) {
      const resp = await hook({
        ...params,
        resource: this.resourceConfig,
        adminforth: this.adminforth,
        fileFormat: this.options.fileFormat ?? 'csv',
      });
      if (resp && (resp.ok === false || resp.error)) {
        return { ok: false, error: resp.error ?? 'Export was rejected by hooks.export.beforeWrite' };
      }
    }

    return { ok: true };
  }

  /**
   * Approximates how much the full result set of the given query will weigh, without reading it.
   * A small probe of records is fetched and its serialized size is multiplied by the total count.
   * Can be called programmatically, e.g. `this.estimateExportSize(filters, sort, adminUser)`.
   */
  public async estimateExportSize(
    filters: any,
    sort: any,
    adminUser?: AdminUser,
  ): Promise<{ totalRows: number; serializedMiB: number; ramMiB: number }> {
    const reader = this.recordsReader(adminUser, undefined, { filters, sort });
    const [totalRows, probe] = await Promise.all([
      reader.count(filters),
      reader.list(filters, SIZE_PROBE_ROWS, 0, sort),
    ]);

    if (!totalRows || probe.length === 0) {
      return { totalRows, serializedMiB: 0, ramMiB: 0 };
    }

    const { fields } = this.getExportColumns();
    const probeRows = probe.map((row) => {
      const exportedOnly: Record<string, any> = {};
      for (const field of fields) {
        exportedOnly[field] = row[field];
      }
      return exportedOnly;
    });

    const bytesPerRow = Buffer.byteLength(JSON.stringify(probeRows), 'utf8') / probe.length;
    const serializedMiB = (bytesPerRow * totalRows) / 1024 / 1024;

    return { totalRows, serializedMiB, ramMiB: serializedMiB * RAM_OVERHEAD_FACTOR };
  }

  /**
   * Export resource records as CSV-ready data.
   * Can be called programmatically, e.g. `this.exportCsv(filters, sort)`.
   */
  public async exportCsv(
    filters: any,
    sort: any,
    options: { adminUser?: AdminUser; headers?: Record<string, string> } = {}
  ): Promise<{
    ok: true;
    data: { fields: string[]; data: unknown[][] };
    columnsToForceQuote: boolean[];
    exportedCount: number;
  } | { ok: false; error: string }> {
    const { adminUser, headers } = options;

    let records: Record<string, any>[];
    try {
      const { serializedMiB } = await this.estimateExportSize(filters, sort, adminUser);
      console.log("Estimated size:", serializedMiB);
      const limit = this.options.classicalUploadLimitMiB ?? DEFAULT_EXPORT_VIA_UPLOAD_BUFFER_SIZE_MB;
      if (serializedMiB > limit) {
        return {
          ok: false,
          error: 'Upload limit exceeded, please filter smaller amount of data for export or contact your administrator'
        };
      }

      records = await this.recordsReader(adminUser, undefined, { filters, sort }).list(filters, 1e6, 0, sort);
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }

    // prepare data for PapaParse unparse
    const { columns, fields, columnsToForceQuote } = this.getExportColumns();

    const hooksResult = await this.runBeforeExportWriteHooks({
      records,
      columns,
      exportMode: 'classical',
      batchOffset: 0,
      adminUser,
    });
    if (!hooksResult.ok) {
      return { ok: false, error: hooksResult.error };
    }

    const rows = records.map((row) => {
      return columns.map((col) => {
        const value = row[col.name];
        if (col.type === AdminForthDataTypes.JSON || col.isArray?.enabled) {
          return value == null ? value : JSON.stringify(value);
        }
        return value;
      });
    });

    if (adminUser) {
      this.tryToAuditLogAction('export', `Export CSV with filters: ${JSON.stringify(filters)} and sort: ${JSON.stringify(sort)}. Total records: ${rows.length}`, adminUser, headers);
    }

    return {
      ok: true,
      data: { fields, data: rows },
      columnsToForceQuote,
      exportedCount: rows.length,
    };
  }

  /**
   * Import records from column-oriented data, creating new records and updating
   * existing ones (matched by primary key).
   * Can be called programmatically, e.g. `this.importCsv(data, { adminUser })`.
   */
  public async importCsv(
    data: Record<string, unknown[]>,
    options: {
      adminUser?: AdminUser;
      headers?: Record<string, string>;
      extra?: HttpExtra;
    } = {}
  ): Promise<{ ok: boolean; importedCount?: number; updatedCount?: number; errors: string[] }> {
    const { adminUser, headers, extra } = options;
    const columns = this.getColumnNames(data);
    const { errors, resourceColumns } = this.validateColumns(columns);
    const resource = this.adminforth.config.resources.find(r => r.resourceId === this.resourceConfig.resourceId)!;

    if (errors.length > 0) {
      return { ok: false, errors };
    }
    const primaryKeyColumn = this.resourceConfig.columns.find(col => col.primaryKey);
    const rows = this.buildRowsFromData(data, columns, resourceColumns, { coerceTypes: true });

    if (adminUser) {
      this.tryToAuditLogAction('import', `Import data with ${Object.keys(data).length} columns`, adminUser, headers);
    }

    let importedCount = 0;
    let updatedCount = 0;
    const limit = pLimit(100);
    const connector = this.adminforth.connectors[resource.dataSource];
    const columnTypes = new Map(resourceColumns.map((col) => [col.name, col.type]));

    await Promise.all(rows.map((row) => limit(async () => {
      try {
        const recordId = primaryKeyColumn ? row[primaryKeyColumn.name] as string : undefined;
        const oldRecord = recordId ? await connector.getRecordByPrimaryKey(resource, recordId) : null;
        if (oldRecord) {
          // before the cells are compared, or the result tells the values of records the user cannot see
          const isThisRecord = Filters.EQ(primaryKeyColumn!.name, recordId);
          // list hooks expect the list query in extra.body, not the imported data
          const listExtra = extra && { ...extra, body: { filters: [isThisRecord], sort: [], limit: null, offset: 0 } };
          if (adminUser && !(await this.recordsReader(adminUser, listExtra).count(isThisRecord))) {
            errors.push(`Record with ${primaryKeyColumn!.name} ${recordId} not found`);
            return;
          }
        }
        const rowErrors = await this.isRowValid(row, oldRecord);
        if (rowErrors.length > 0) {
          errors.push(...rowErrors);
          return;
        }
        if (oldRecord) {
          // only the cells the file changes are written, so exported columns hidden from the edit
          // form, like the primary key or a creation date, pass when they come back unchanged
          const updates = Object.fromEntries(
            Object.entries(row).filter(([field, value]) => {
              // a rounded key can belong to another record
              const isRoundedKey = field === primaryKeyColumn!.name && typeof value === 'number'
                && !Number.isSafeInteger(value) && (Number.isInteger(value) || String(value).length > 15);
              return !importedValueIsUnchanged(value, oldRecord[field], isRoundedKey ? undefined : columnTypes.get(field));
            })
          );
          if (Object.keys(updates).length > 0) {
            const { error } = await this.importWriter({ adminUser, extra, oldRecord }).update(recordId, updates);
            if (error) {
              errors.push(error);
              return;
            }
          }
          updatedCount++;
          return;
        }
        const { error } = await this.importWriter({ adminUser, extra }).create(this.cellsOfNewRecord(row));
        if (error) {
          errors.push(error);
          return;
        }
        importedCount++;
      } catch (e: any) {
        errors.push(e.message);
      }
    })));

    return { ok: true, importedCount, updatedCount, errors };
  }

  /**
   * Import only records that do not already exist (matched by primary key).
   * Can be called programmatically, e.g. `this.importCsvNewOnly(data, { adminUser })`.
   */
  public async importCsvNewOnly(
    data: Record<string, unknown[]>,
    options: {
      adminUser?: AdminUser;
      headers?: Record<string, string>;
      extra?: HttpExtra;
    } = {}
  ): Promise<{ ok: boolean; importedCount?: number; errors: string[] }> {
    const { adminUser, headers, extra } = options;
    const columns = this.getColumnNames(data);
    const { errors, resourceColumns } = this.validateColumns(columns);
    if (errors.length > 0) {
      return { ok: false, errors };
    }

    const primaryKeyColumn = this.resourceConfig.columns.find(col => col.primaryKey);
    const rows = this.buildRowsFromData(data, columns, resourceColumns, { coerceTypes: true });

    if (adminUser) {
      this.tryToAuditLogAction('import', `Import data (new only) with ${Object.keys(data).length} columns`, adminUser, headers);
    }

    let importedCount = 0;
    const limit = pLimit(100);

    await Promise.all(rows.map((row) => limit(async () => {
      try {
        if (primaryKeyColumn && row[primaryKeyColumn.name]) {
          const existingRecord = await this.adminforth.resource(this.resourceConfig.resourceId)
            .list([Filters.EQ(primaryKeyColumn.name, row[primaryKeyColumn.name])]);

          if (existingRecord.length > 0) {
            return;
          }
        }
        const rowErrors = await this.isRowValid(row);
        if (rowErrors.length > 0) {
          errors.push(...rowErrors);
          return;
        }
        const { error } = await this.importWriter({ adminUser, extra }).create(this.cellsOfNewRecord(row));
        if (error) {
          errors.push(error);
          return;
        }
        importedCount++;
      } catch (e: any) {
        errors.push(e.message);
      }
    })));

    return { ok: true, importedCount, errors };
  }

  /**
   * Check how many of the given records already exist (matched by primary key).
   * Can be called programmatically, e.g. `this.checkRecords(data, adminUser)`.
   */
  public async checkRecords(data: Record<string, unknown[]>, adminUser?: AdminUser): Promise<{
    ok: true;
    total: number;
    existingCount: number;
    newCount: number;
  }> {
    const primaryKeyColumn = this.resourceConfig.columns.find(col => col.primaryKey);
    const columns = this.getColumnNames(data);
    const rows = this.buildRowsFromData(data, columns, undefined, { coerceTypes: false });

    const primaryKeys = [...new Set(rows
      .map(row => primaryKeyColumn ? row[primaryKeyColumn.name] : undefined)
      .filter(key => key !== undefined && key !== null && key !== ''))];

    if (primaryKeys.length === 0) {
      return { ok: true, total: rows.length, existingCount: 0, newCount: rows.length };
    }

    let existingCount = 0;
    for (let i = 0; i < primaryKeys.length; i += KEYS_PER_QUERY) {
      existingCount += await this.recordsReader(adminUser, undefined, { data })
        .count(Filters.IN(primaryKeyColumn!.name, primaryKeys.slice(i, i + KEYS_PER_QUERY)));
    }

    return {
      ok: true,
      total: rows.length,
      existingCount,
      newCount: rows.length - existingCount,
    };
  }

  /**
   * An empty cell of a new record means the record has no value there, so it is left out: the
   * column gets its default, and an empty column hidden from the create form does not fail the
   * column rules of the form.
   */
  private cellsOfNewRecord(row: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(row).filter(([, value]) => !isEmptyCell(value)));
  }

  private getColumnNames(data: Record<string, unknown[]>): string[] {
    return Object.keys(data ?? {});
  }

  private validateColumns(columns: string[]): {
    errors: string[];
    resourceColumns: AdminForthResourceColumn[];
  } {
    const errors: string[] = [];
    const resourceColumns: AdminForthResourceColumn[] = [];

    columns.forEach((col) => {
      const resourceColumn = this.resourceConfig.columns.find((c) => c.name === col);
      if (!resourceColumn) {
        const similar = suggestIfTypo(this.resourceConfig.columns.map((c) => c.name), col);
        errors.push(
          `Column '${col}' defined in import file not found in resource '${this.resourceConfig.resourceId}'. ${
            similar
              ? `If you mean '${similar}', rename it in the import file`
              : 'If column is in database but not in resource configuration, add it with showIn: { all: false }'
          }`
        );
        return;
      }
      resourceColumns.push(resourceColumn);
    });

    return { errors, resourceColumns };
  }

  private buildRowsFromData(
    data: Record<string, unknown[]>,
    columns: string[],
    resourceColumns?: AdminForthResourceColumn[],
    { coerceTypes }: { coerceTypes: boolean } = { coerceTypes: true }
  ) {
    const columnValues: unknown[][] = Object.values(data ?? {});
    if (columns.length === 0 || columnValues.length === 0) {
      return [];
    }

    const rows: Record<string, unknown>[] = [];
    const rowCount = columnValues[0].length;

    for (let i = 0; i < rowCount; i++) {
      const row: Record<string, unknown> = {};
      for (let j = 0; j < columns.length; j++) {
        const val = columnValues[j][i];
        const resourceCol = resourceColumns?.[j]
          ?? this.resourceConfig.columns.find((col) => col.name === columns[j]);
        if (resourceCol?.virtual) {
          continue;
        }
        row[columns[j]] = coerceTypes
          ? this.coerceValue(resourceCol, val)
          : val;
      }
      if (Object.keys(row).length === 0) {
        continue;
      }
      rows.push(row);
    }

    return rows;
  }

  private coerceValue(resourceCol: AdminForthResourceColumn | undefined, val: unknown): unknown {
    if (!resourceCol || val === '') {
      return val === '' && (resourceCol?.type === AdminForthDataTypes.JSON || resourceCol?.isArray?.enabled) ? null : val;
    }

    const enumItem = resourceCol.enum?.find((item) => String(item.value) === val);
    if (enumItem) {
      return enumItem.value;
    }

    if (
      (resourceCol.type === AdminForthDataTypes.INTEGER
        || resourceCol.type === AdminForthDataTypes.FLOAT)
    ) {
      if (val === null || !String(val).trim()) return null; // Number(null) and Number(' ') are 0
      const number = +(val as string);
      // a JS number rounds integers past 2^53
      if (
        resourceCol.type === AdminForthDataTypes.INTEGER && !Number.isSafeInteger(number)
        && typeof val === 'string' && /^\s*-?\d+\s*$/.test(val)
        && keepsLongIntegers(this.adminforth.connectors[this.resourceConfig.dataSource], resourceCol)
      ) {
        return BigInt(val).toString();
      }
      return number;
    }

    if (resourceCol.type === AdminForthDataTypes.BOOLEAN) {
      if (typeof val === 'string') {
        return ['true', '1', 'yes', 'y', 't', 'on'].includes(val.toLowerCase()) || (['false', '0', 'no', 'n', 'f', 'off'].includes(val.toLowerCase()) ? false : val);
      }
      return val === 1 || val === true;
    }

    if (resourceCol.type === AdminForthDataTypes.JSON || resourceCol.isArray?.enabled) {
      if (typeof val === 'string') {
        try {
          return JSON.parse(val);
        } catch {
          return val;
        }
      }
      return val;
    }

    if (resourceCol.type === AdminForthDataTypes.TIME && typeof val === 'string') {
      // Excel keeps a time cell as a time on the first day of its calendar
      return val.replace(/^(?:1899-12-30|1904-01-01)T(.+?)(?:\.000)?Z$/, '$1');
    }

    return val;
  }

}
