// The phone's wiring of the Google Review invitation (lib/googleReview.js): the records are kept in AsyncStorage, per signed-in account
// (the account id comes from the session token, as for the drafts and the upload journal).
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createInviteStore } from './googleReview';
import { currentAccountId } from './pendingSubmissionStore';

export const reviewInviteStore = createInviteStore({ storage: AsyncStorage, getUserId: currentAccountId });
