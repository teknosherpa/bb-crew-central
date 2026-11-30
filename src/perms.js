'use strict';
// Permission catalogue. Every protected route checks one of these on the server.
const PERMISSIONS = {
  'dashboard.admin': 'See the Owner/Administrator dashboard',
  'team.view': 'See basic records of employees at the same location or department (Managers and Crew Leads)',
  'employees.view': 'View full employee profiles and records',
  'employees.manage': 'Add employees, edit profiles, invite, activate, suspend and deactivate accounts',
  'employees.confidential': 'View and add confidential management notes and restricted personnel information',
  'corrections.review': 'Review employee correction requests',
  'org.manage': 'Manage company locations and departments',
  'announcements.manage': 'Create, edit, publish, schedule, pin and archive announcements; track acknowledgments',
  'reports.view': 'Run and download operational reports within authorized scope',
  'reports.confidential': 'Download individual employee files, audit log exports and permission reports',
  'audit.view': 'View the administrative audit trail',
  'documents.manage': 'Upload, version, assign and archive company documents; track document acknowledgments',
  'documents.regulatory': 'View and manage restricted regulatory and compliance documents',
  'forms.manage': 'Build forms and checklists, review all submissions, and record amendments',
  'requests.review': 'Review, approve, deny, assign and resolve requests in the approval center',
  'fleet.view': 'See fleet details, inspection records, equipment and maintenance for authorized locations',
  'fleet.manage': 'Add and edit vehicles, checklists, equipment inventories, preventative maintenance and vehicle expenses; place vehicles out of service',
  'fleet.return_to_service': 'Authorize out-of-service vehicles to return to service',
  'maintenance.manage': 'Review, assign, schedule, cost and close maintenance requests',
  'timeoff.review': 'Review time-off requests and see the absence calendar for authorized locations',
  'schedule.view': 'See crew schedules and job details for authorized locations',
  'schedule.manage': 'Create and change jobs and crew, driver and vehicle assignments',
  'incidents.manage': 'See and investigate incident, damage and injury reports for authorized locations',
  'incidents.medical': 'See restricted injury and medical details in incident reports',
  'scope.manage': 'Review scope changes and record revised estimates, approvals and customer authorization',
  'training.manage': 'Create, publish and assign training courses; record completions and certifications; manage onboarding; download training files',
  'training.verify': 'Record supervisor verification of practical skills for employees at authorized locations',
  'training.regulatory': 'Approve regulatory and compliance training content before it is published',
  'messages.manage': 'Create channels, manage channel membership and moderate messages',
  'messages.urgent': 'Send urgent messages and post in management-only channels',
  'messages.export': 'Export message histories for documented business purposes (Owner only by default)',
  'rewards.manage': 'Award recognition and badges, verify customer feedback, run competitions, manage the rewards catalog, and approve nominations and redemptions',
  'compliance.view': 'See the UTC Audit and Compliance Center dashboard, gap analysis and renewal calendar',
  'compliance.manage': 'Configure compliance requirements, record exceptions, manage renewals and corrective actions',
  'audits.manage': 'Open regulatory audit cases and generate, finalize and record submission of audit packages',
  'drivers.view': 'See driver qualification status for authorized locations',
  'drivers.manage': 'Maintain driver qualification files and record driver authorization decisions',
  'holds.manage': 'Place and release preservation holds (Owner only)',
  'retention.manage': 'Set record retention policies and record disposal authorizations (Owner only)',
  'settings.manage': 'Change company branding and application settings',
  'roles.manage': 'Create permission levels and assign administrative permissions (Owner only)',
  'data.export': 'Download the full company data export and backups (Owner only)',
};

// Permissions that can never be held by any role except Owner.
const OWNER_ONLY = new Set(['roles.manage', 'data.export', 'settings.manage', 'retention.manage', 'holds.manage']);

const DEFAULT_ROLES = [
  { key: 'owner', name: 'Owner', rank: 100, description: 'Full authorized administrative access.', permissions: [] },
  {
    key: 'admin', name: 'Administrator', rank: 80,
    description: 'Access to tools authorized by ownership.',
    permissions: ['dashboard.admin', 'team.view', 'employees.view', 'employees.manage', 'corrections.review',
      'announcements.manage', 'reports.view', 'documents.manage', 'documents.regulatory', 'forms.manage', 'requests.review',
      'fleet.view', 'fleet.manage', 'fleet.return_to_service', 'maintenance.manage',
      'timeoff.review', 'schedule.view', 'schedule.manage', 'incidents.manage', 'scope.manage',
      'training.manage', 'training.verify', 'messages.manage', 'messages.urgent', 'rewards.manage',
      'compliance.view', 'compliance.manage', 'audits.manage', 'drivers.view', 'drivers.manage'],
  },
  {
    key: 'manager', name: 'Manager / Crew Lead', rank: 50,
    description: 'Limited capabilities for assigned crews.',
    permissions: ['team.view', 'requests.review', 'fleet.view', 'timeoff.review', 'schedule.view', 'training.verify', 'messages.urgent', 'drivers.view'],
  },
  { key: 'crew', name: 'Crew Member', rank: 10, description: 'Personal dashboard and employee tools.', permissions: [] },
];

module.exports = { PERMISSIONS, OWNER_ONLY, DEFAULT_ROLES };
