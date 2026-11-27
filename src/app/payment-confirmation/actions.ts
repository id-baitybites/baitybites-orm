"use server";

import { getAllLeads, updateLeadStatus, type LeadStatus } from "@/lib/leads-store";
import { uploadToCloudinary } from "@/lib/cloudinary";
import { resolvePlanPricing } from "@/lib/plan-quota";

export interface PublicPaymentConfirmationLead {
  id: string;
  businessName: string;
  contactName: string;
  email: string;
  phone: string;
  selectedPlan: string;
  planPrice: string;
  planTag: string;
  invoiceNumber: string;
  invoiceAmount?: number | null;
  status: LeadStatus;
  paymentProofUrl?: string | null;
  paymentSenderName?: string | null;
  paymentBankName?: string | null;
  paymentSubmittedAt?: string | null;
  createdAt: string;
}

function resolvePlanDetails(selectedPlan: string) {
  const pricing = resolvePlanPricing(selectedPlan);
  return { planPrice: pricing.priceLabel, planTag: pricing.planTag };
}

export async function getLeadForPaymentConfirmation(
  leadId?: string,
  invoiceNo?: string
): Promise<{ success: boolean; lead?: PublicPaymentConfirmationLead; error?: string }> {
  try {
    const cleanLeadId = leadId?.trim();
    const cleanInvoice = invoiceNo?.trim();

    if (!cleanLeadId && !cleanInvoice) {
      return { success: false, error: "Parameter identifikasi invoice atau data registrasi tidak ditemukan." };
    }

    const leads = await getAllLeads();
    const found = leads.find((l) => {
      if (cleanLeadId && l.id.toLowerCase() === cleanLeadId.toLowerCase()) return true;
      if (cleanInvoice) {
        const computedInvoice = `INV-BB-${l.id.toUpperCase().replace(/[^A-Z0-9]/g, "")}`;
        if (l.invoiceNumber?.toLowerCase() === cleanInvoice.toLowerCase()) return true;
        if (computedInvoice.toLowerCase() === cleanInvoice.toLowerCase()) return true;
      }
      return false;
    });

    if (!found) {
      return { success: false, error: "Data tagihan atau invoice klien tidak ditemukan dalam database." };
    }

    const { planPrice, planTag } = resolvePlanDetails(found.selectedPlan);
    const invoiceNumber = found.invoiceNumber || `INV-BB-${found.id.toUpperCase().replace(/[^A-Z0-9]/g, "")}`;

    return {
      success: true,
      lead: {
        id: found.id,
        businessName: found.businessName,
        contactName: found.contactName,
        email: found.email,
        phone: found.phone,
        selectedPlan: found.selectedPlan,
        planPrice,
        planTag,
        invoiceNumber,
        invoiceAmount: found.invoiceAmount,
        status: found.status,
        paymentProofUrl: found.paymentProofUrl,
        paymentSenderName: found.paymentSenderName,
        paymentBankName: found.paymentBankName,
        paymentSubmittedAt: found.paymentSubmittedAt,
        createdAt: found.createdAt,
      },
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Terjadi kesalahan saat memuat data tagihan.";
    return { success: false, error: msg };
  }
}

export async function submitPaymentProofAction(payload: {
  leadId: string;
  bankSenderName: string;
  bankName: string;
  targetBank: string;
  referenceNumber?: string;
  imageBase64: string;
}): Promise<{ success: boolean; message: string; lead?: PublicPaymentConfirmationLead }> {
  try {
    const { leadId, bankSenderName, bankName, targetBank, referenceNumber, imageBase64 } = payload;

    if (!leadId) {
      return { success: false, message: "ID registrasi tidak valid." };
    }
    if (!bankSenderName.trim()) {
      return { success: false, message: "Nama pemilik rekening pengirim wajib diisi." };
    }
    if (!bankName.trim()) {
      return { success: false, message: "Bank asal pengirim wajib dipilih atau diisi." };
    }
    if (!imageBase64 || !imageBase64.startsWith("data:image/")) {
      return { success: false, message: "File bukti transfer wajib dilampirkan dalam format gambar (JPG/PNG/WebP)." };
    }

    // Validasi prasyarat status: hanya invoice aktif yang boleh mengunggah bukti pembayaran
    const leads = await getAllLeads();
    const existingLead = leads.find((l) => l.id === leadId);
    if (!existingLead) {
      return { success: false, message: "Data tagihan registrasi tidak ditemukan." };
    }
    if (existingLead.status !== "INVOICE_DIKIRIM" && existingLead.status !== "BUKTI_DITERIMA") {
      return {
        success: false,
        message: `Konfirmasi pembayaran tidak dapat diproses karena status pendaftaran saat ini adalah "${existingLead.status}".`,
      };
    }

    // 1. Upload ke Cloudinary
    let proofUrl = "";
    const uploadRes = await uploadToCloudinary(imageBase64, "payment-proofs");
    if (uploadRes.success && uploadRes.url) {
      proofUrl = uploadRes.url;
    } else {
      console.warn("Upload bukti transfer ke cloud media bermasalah:", uploadRes.error);
      // Fallback keselamatan: jika koneksi gateway media terkendala,
      // simpan representasi gambar langsung ke database agar verifikasi pembayaran klien tidak terhambat
      if (imageBase64 && imageBase64.startsWith("data:image/") && imageBase64.length <= 4 * 1024 * 1024) {
        proofUrl = imageBase64;
      } else {
        return {
          success: false,
          message:
            uploadRes.error ||
            "Gagal mengunggah foto bukti transfer. Silakan periksa ukuran berkas dan coba kembali.",
        };
      }
    }
    const internalNotes = `Bukti transfer diunggah mandiri via portal konfirmasi. Pengirim: ${bankSenderName.trim()} (${bankName.trim()}) ke ${targetBank.trim()}. Ref: ${referenceNumber?.trim() || "-"}`;

    // 2. Update status lead ke BUKTI_DITERIMA langsung via leads-store setelah validasi prasyarat
    const updatedLead = await updateLeadStatus(
      leadId,
      "BUKTI_DITERIMA",
      internalNotes,
      {
        paymentProofUrl: proofUrl,
        paymentSenderName: bankSenderName.trim(),
        paymentBankName: `${bankName.trim()} ke ${targetBank.trim()}`,
        paymentSubmittedAt: new Date(),
      }
    );

    if (!updatedLead) {
      return {
        success: false,
        message: "Gagal memperbarui status konfirmasi pembayaran di database.",
      };
    }

    const { planPrice, planTag } = resolvePlanDetails(updatedLead.selectedPlan);
    const invoiceNumber = updatedLead.invoiceNumber || `INV-BB-${updatedLead.id.toUpperCase().replace(/[^A-Z0-9]/g, "")}`;

    return {
      success: true,
      message: "Bukti transfer berhasil dikirim. Tim verifikasi kami akan meninjau pembayaran dalam waktu 1x24 jam kerja.",
      lead: {
        id: updatedLead.id,
        businessName: updatedLead.businessName,
        contactName: updatedLead.contactName,
        email: updatedLead.email,
        phone: updatedLead.phone,
        selectedPlan: updatedLead.selectedPlan,
        planPrice,
        planTag,
        invoiceNumber,
        invoiceAmount: updatedLead.invoiceAmount,
        status: updatedLead.status,
        paymentProofUrl: updatedLead.paymentProofUrl,
        paymentSenderName: updatedLead.paymentSenderName,
        paymentBankName: updatedLead.paymentBankName,
        paymentSubmittedAt: updatedLead.paymentSubmittedAt,
        createdAt: updatedLead.createdAt,
      },
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Terjadi kendala saat memproses konfirmasi bukti transfer.";
    return { success: false, message: msg };
  }
}
