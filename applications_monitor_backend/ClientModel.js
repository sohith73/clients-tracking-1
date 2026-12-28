import mongoose from "mongoose";

export const ClientSchema = new mongoose.Schema({
  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true
  },
  name: {
    type: String,
    required: true,
    trim: true
  },
  clientNumber: {
    type: Number,
    required: false,
    default: null
  },
  jobDeadline: {
    type: String,
    required: true,
    default: ' '
  },
  applicationStartDate: {
    type: String,
    required: true,
    default: ' '
  },
  dashboardInternName: {
    type: String,
    required: true,
    default: ' '
  },
  dashboardTeamLeadName: {
    type: String,
    required: true,
    default: ' '
  },
  planType: {
    type: String,
    enum: ["ignite", "professional", "executive", "prime"],
    required: true,
    default: "ignite"
  },
  planPrice: {
    type: Number,
    required: true,
    default: 199
  },
  onboardingDate: {
    type: String,
    required: true,
    default: Date.now()
  },
  whatsappGroupMade: {
    type: Boolean,
    required: true,
    default: false
  },
  whatsappGroupMadeDate: {
    type: String,
    required: true,
    default: ' '
  },
  dashboardCredentialsShared: {
    type: Boolean,
    required: true,
    default: false
  },
  dashboardCredentialsSharedDate: {
    type: String,
    required: true,
    default: ' '
  },
  resumeSent: {
    type: Boolean,
    required: true,
    default: false
  },
  resumeSentDate: {
    type: String,
    required: true,
    default: ' '
  },
  coverLetterSent: {
    type: Boolean,
    required: true,
    default: false
  },
  coverLetterSentDate: {
    type: String,
    required: true,
    default: ' '
  },
  portfolioMade: {
    type: Boolean,
    required: true,
    default: false
  },
  portfolioMadeDate: {
    type: String,
    required: false,
    default: ' '
  },
  linkedinOptimization: {
    type: Boolean,
    required: true,
    default: false
  },
  linkedinOptimizationDate: {
    type: String,
    required: true,
    default: ' '
  },
  gmailCredentials: {
    email: {
      type: String,
      required: false,
      default: ""
    },
    password: {
      type: String,
      required: false,
      default: ""
    }
  },
  dashboardCredentials: {
    username: {
      type: String,
      required: false,
      default: ""
    },
    password: {
      type: String,
      required: false,
      default: ""
    }
  },
  linkedinCredentials: {
    username: {
      type: String,
      required: false,
      default: ""
    },
    password: {
      type: String,
      required: false,
      default: ""
    }
  },
  amountPaid: {
    type: String,
    required: false,
    default: '0'
  },
  /** ISO currency code the client paid in (amountPaid also carries a symbol/code prefix). */
  currency: {
    type: String,
    enum: ["USD", "INR", "GBP", "EUR", "CAD", "AUD", "AED", "SAR", "QAR", "KWD", "BHD", "OMR"],
    default: "USD"
  },
  amountPaidDate: {
    type: String,
    required: true,
    default: ' '
  },
  modeOfPayment: {
    type: String,
    enum: ["paypal", "wire_transfer", "inr", "stripe"],
    required: true,
    default: "paypal"
  },
  /** Client Job Analysis: USA / Canada / UK / Australia / Europe (optional until set). */
  clientCountry: {
    type: String,
    enum: ["USA", "Canada", "UK", "Australia", "Europe", "UAE", "Saudi Arabia", "Qatar", "Kuwait", "Bahrain", "Oman"],
    required: false,
    default: undefined,
  },
  status: {
    type: String,
    enum: ["active", "inactive"],
    required: true,
    default: "active"
  },
  isPaused: {
    type: Boolean,
    required: false,
    default: false
  },
  /** Set when client enters explicit Paused (not New/onboarding). Cleared on unpause. Used for "days paused" on onboarding cards. */
  pausedAt: {
    type: Date,
    required: false,
    default: null
  },
  /** True while client is in onboarding (resume, LinkedIn, etc.). No Discord reminders until ticket reaches Applications In Progress. */
  onboardingPhase: {
    type: Boolean,
    required: false,
    default: false
  },
  /**
   * When the Upgrade and Refer n Earn buttons were permanently withdrawn from
   * this client's portal. Set by utils/clientPerks.js when the client is
   * inactive AND has had no job added or applied for 14 days.
   *
   * WRITE-ONCE. Nothing in the codebase clears this. Reviving the client does
   * not restore the buttons; a human clearing this field is the only way back,
   * which is what "disabled for ever" was asked for. Null means the perks are
   * live.
   */
  perksDisabledAt: {
    type: Date,
    required: false,
    default: null
  },
  /** Why the perks were withdrawn, so the row explains itself without the code. */
  perksDisabledReason: {
    type: String,
    required: false,
    default: ''
  },
  jobStatus: {
    type: String,
    enum: ["still_searching", "job_done"],
    required: true,
    default: "still_searching"
  },
  companyName: {
    type: String,
    required: true,
    default: ' '
  },
  lastApplicationDate: {
    type: String,
    required: true,
    default: ' '
  },
  operationsName: {
    type: String,
    required: false,
    default: '',
    trim: true
  },
  addons: {
    type: Array,
    required: false,
    default: []
  },
  upgradePayments: {
    type: Array,
    required: false,
    default: []
  },
  paymentEmail: {
    type: String,
    required: false,
    lowercase: true,
    trim: true,
    default: ""
  },
  crmEmail: {
    type: String,
    required: false,
    lowercase: true,
    trim: true,
    default: ""
  },
  // Whether a JobRight account has been created for this client. Seeded in bulk
  // by GET /scripts/jobrightsync from data/jobrightClients.js, and corrected one
  // row at a time by PATCH /api/clients/:email/jobright behind the dropdown in
  // Client Job Analysis. Defaults to false so a client nobody has touched reads
  // as "not created" rather than as unknown.
  jobrightCreated: {
    type: Boolean,
    required: false,
    default: false
  },
  // When the flag was last set to true, for auditing a sync run.
  jobrightCreatedAt: {
    type: Date,
    required: false,
    default: null
  },
  // Dynamic per-plan milestone tracking. Keys come from PLAN_MILESTONES
  // ('started', 'count_250', 'count_350', 'count_700', 'completed').
  // Each value: { sent: Boolean, at: Date, count: Number }.
  milestonesNotified: {
    type: mongoose.Schema.Types.Mixed,
    default: () => ({})
  },
  createdAt: {
    type: String,
    default: () => new Date().toLocaleString('en-US', 'Asia/Kolkata'),
    required: true,
    immutable: true
  },
  updatedAt: {
    type: String,
    required: true,
    default: () => new Date().toLocaleString('en-US', 'Asia/Kolkata')
  }
});

export const ClientModel = mongoose.model('DashboardTracking', ClientSchema);
